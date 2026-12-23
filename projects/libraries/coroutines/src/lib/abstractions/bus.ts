import type { Actor, ActorStopOptions } from "../worker/types";

export type ActorBusTarget = string | string[];
export type ActorBusSender = string;

export type ActorBusMessage<T = any> = {
  kind: "actor-bus";
  topic: string;
  payload: T;
  from?: ActorBusSender;
  to?: ActorBusTarget;
};

export type ActorBusDispatchOptions = {
  from?: ActorBusSender;
  includeSelf?: boolean;
};

export type ActorBusHandler<T = any> = (
  message: ActorBusMessage<T>
) => void | Promise<void>;

export type ActorMessageContext = {
  from?: string;
  to?: ActorBusTarget;
  topic?: string;
};

export type ActorRequestHandler<Q = any, D = any> = (
  topic: string,
  request: Q,
  message: ActorMessageContext
) => Promise<D> | D;

export type ActorInternals = {
  stop(options?: ActorStopOptions): Promise<void>;
  post(msg: any): void;
  request(topic: string, msg: any, signal?: AbortSignal): Promise<any>;
};

type ActorBusRegistration = {
  actor: Actor;
  name: string;
};

const actorRequestHandlers = new Map<string, ActorRequestHandler<any, any>>();
const actorBusRegistrationsById = new Map<string, ActorBusRegistration>();
const actorBusRegistrationsByActor = new Map<Actor, ActorBusRegistration>();
const actorBusDirectListeners = new Map<string, Set<ActorBusHandler>>();
const actorBusListeners = new Set<ActorBusHandler>();
let actorBusListenersSnapshot: ActorBusHandler[] | null = null;
const actorInternalsMap = new WeakMap<Actor, ActorInternals>();

export function registerActorRequestHandler<Q = any, D = any>(
  name: string,
  handler: ActorRequestHandler<Q, D>
): () => void {
  actorRequestHandlers.set(name, handler);
  return () => actorRequestHandlers.delete(name);
}

export function unregisterActorRequestHandler(name: string): void {
  actorRequestHandlers.delete(name);
}

export const getActorRequestHandler = (
  name: string,
): ActorRequestHandler<any, any> | undefined => actorRequestHandlers.get(name);

export function createActorBusMessage<T = any>(
  topic: string,
  payload: T,
  options?: { from?: string; to?: ActorBusTarget }
): ActorBusMessage<T> {
  const message: ActorBusMessage<T> = {
    kind: "actor-bus",
    topic,
    payload,
  };
  if (options?.from !== undefined) message.from = options.from;
  if (options?.to !== undefined) message.to = options.to;
  return message;
}

export function isActorBusMessage<T = any>(
  value: unknown
): value is ActorBusMessage<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as ActorBusMessage<T>).kind === "actor-bus" &&
    typeof (value as ActorBusMessage<T>).topic === "string"
  );
}

export const normalizeActorBusTargets = (to?: ActorBusTarget): string[] =>
  !to ? [] : Array.isArray(to) ? [...to] : [to];

export const resolveActorTarget = (
  actorOrName: Actor | string,
): Actor | undefined =>
  typeof actorOrName === "string"
    ? actorBusRegistrationsById.get(actorOrName)?.actor
    : actorOrName;

export const resolveActorBusTarget = (
  to: Actor | string | string[],
): string | string[] =>
  Array.isArray(to) ? to : typeof to === "string" ? to : to.name;

export const setActorInternals = (
  actor: Actor,
  internals: ActorInternals,
): void => {
  actorInternalsMap.set(actor, internals);
};

export const getActorInternals = (actor: Actor): ActorInternals => {
  const internals = actorInternalsMap.get(actor);
  if (!internals) {
    throw new Error(`Actor "${actor.name}" is unavailable`);
  }
  return internals;
};

export const tryActorInternals = (
  actor: Actor,
): ActorInternals | undefined => actorInternalsMap.get(actor);

export const warnAsyncActorBusFailure = (scope: string, error: unknown) => {
  console.warn(`${scope} failed:`, error);
};

const deliverActorBusMessage = (
  actor: Actor,
  message: ActorBusMessage,
): void => {
  try {
    tryActorInternals(actor)?.post(message);
  } catch (error) {
    warnAsyncActorBusFailure("Actor bus delivery", error);
  }
};

const getActorBusListenersSnapshot = (): readonly ActorBusHandler[] => {
  if (actorBusListenersSnapshot === null) {
    actorBusListenersSnapshot = Array.from(actorBusListeners);
  }
  return actorBusListenersSnapshot;
};

/**
 * Calls one bus subscriber without allocating a promise for synchronous
 * handlers. Sync throws and async rejections are both reported through the
 * same warning path so one failing subscriber cannot break delivery.
 */
const invokeActorBusHandler = (
  handler: ActorBusHandler,
  message: ActorBusMessage,
): void => {
  let result: void | Promise<void>;
  try {
    result = handler(message);
  } catch (error) {
    warnAsyncActorBusFailure("Actor bus subscriber", error);
    return;
  }

  if (result && typeof (result as PromiseLike<void>).then === "function") {
    void Promise.resolve(result).catch((error) => {
      warnAsyncActorBusFailure("Actor bus subscriber", error);
    });
  }
};

const notifyActorBusSubscribers = (message: ActorBusMessage): void => {
  const globalHandlers = getActorBusListenersSnapshot();
  if (globalHandlers.length === 0 && actorBusDirectListeners.size === 0) {
    return;
  }

  for (const handler of globalHandlers) {
    invokeActorBusHandler(handler, message);
  }

  if (actorBusDirectListeners.size === 0 || message.to === undefined) {
    return;
  }

  const targetNames = typeof message.to === "string" ? [message.to] : message.to;
  for (const name of targetNames) {
    const handlers = actorBusDirectListeners.get(name);
    if (!handlers || handlers.size === 0) continue;
    for (const handler of handlers) {
      invokeActorBusHandler(handler, message);
    }
  }
};

export function unregisterActorBusTarget(idOrActor: string | Actor): void {
  const registration =
    typeof idOrActor === "string"
      ? actorBusRegistrationsById.get(idOrActor)
      : actorBusRegistrationsByActor.get(idOrActor);

  if (!registration) return;

  actorBusRegistrationsById.delete(registration.name);
  actorBusRegistrationsByActor.delete(registration.actor);
}

export function registerActorBusTarget(
  name: string,
  actor: Actor,
): () => void {
  const existingRegistration = actorBusRegistrationsById.get(name);
  if (existingRegistration && existingRegistration.actor !== actor) {
    throw new Error(`Actor name "${name}" is already registered`);
  }

  unregisterActorBusTarget(actor);

  const registration = { actor, name };
  actorBusRegistrationsById.set(name, registration);
  actorBusRegistrationsByActor.set(actor, registration);

  return () => unregisterActorBusTarget(actor);
}

export function clearActorBusListeners(): void {
  actorBusDirectListeners.clear();
  actorBusListeners.clear();
  actorBusListenersSnapshot = null;
  actorRequestHandlers.clear();
}

function deliverActorBusBroadcast(
  message: ActorBusMessage,
  includeSelf: boolean | undefined,
): void {
  for (const registration of actorBusRegistrationsById.values()) {
    if (
      message.from &&
      !includeSelf &&
      registration.name === message.from
    ) {
      continue;
    }
    deliverActorBusMessage(registration.actor, message);
  }
}

export function dispatchActorBusMessage<T = any>(
  message: ActorBusMessage<T>,
  options?: { fromActor?: Actor; includeSelf?: boolean },
): void {
  let routedMessage: ActorBusMessage = message;
  const from =
    message.from ??
    (options?.fromActor
      ? actorBusRegistrationsByActor.get(options.fromActor)?.name ??
        options.fromActor.name
      : undefined);

  if (from !== undefined && message.from !== from) {
    if (message.from === undefined && Object.isExtensible(message)) {
      message.from = from;
    } else {
      routedMessage = { ...message, from };
    }
  }

  notifyActorBusSubscribers(routedMessage);

  const to = routedMessage.to;
  if (to === undefined) {
    deliverActorBusBroadcast(routedMessage, options?.includeSelf);
    return;
  }

  if (typeof to === "string") {
    const registration = actorBusRegistrationsById.get(to);
    if (registration) {
      deliverActorBusMessage(registration.actor, routedMessage);
    }
    return;
  }

  const length = to.length;
  if (length === 0) {
    deliverActorBusBroadcast(routedMessage, options?.includeSelf);
    return;
  }

  if (length === 1) {
    const registration = actorBusRegistrationsById.get(to[0]);
    if (registration) {
      deliverActorBusMessage(registration.actor, routedMessage);
    }
    return;
  }

  if (length <= 16) {
    for (let index = 0; index < length; index += 1) {
      const target = to[index];
      if (to.indexOf(target) !== index) continue;
      const registration = actorBusRegistrationsById.get(target);
      if (registration) {
        deliverActorBusMessage(registration.actor, routedMessage);
      }
    }
    return;
  }

  const seen = new Set<string>();
  for (let index = 0; index < length; index += 1) {
    const target = to[index];
    if (seen.has(target)) continue;
    seen.add(target);
    const registration = actorBusRegistrationsById.get(target);
    if (registration) {
      deliverActorBusMessage(registration.actor, routedMessage);
    }
  }
}

export const subscribeActorBus = (
  handler: ActorBusHandler,
): (() => void) => {
  actorBusListeners.add(handler);
  actorBusListenersSnapshot = null;
  return () => {
    const removed = actorBusListeners.delete(handler);
    if (removed) {
      actorBusListenersSnapshot = null;
    }
    return removed;
  };
};