/**
 * Application-supplied message codec for worker transport.
 *
 * Coroutines ships no codec dependency: callers may opt in per executor or
 * actor by supplying an object implementing this interface. Both ends of a
 * worker connection must use the same codec.
 */
export type EncodedMessage = {
  /** Structured-cloneable or transferable wire representation. */
  payload: unknown;
  /** Optional transfer list owned by the encoded payload. */
  transfer?: Transferable[];
  /** Optional marker for codecs that encode to a binary representation. */
  binary?: boolean;
};

/**
 * How generated workers load the codec implementation.
 *
 * Generated worker scripts are inline module scripts. A codec that closes over
 * module imports (such as `@epikodelabs/jargon`) must describe how workers
 * obtain its encode/decode functions here; self-contained codec functions are
 * serialized into the worker script automatically.
 */
export type WorkerCodecModule = {
  /** Absolute URL of an ES module exporting encode/decode functions. */
  readonly module?: string;
  /** Inline ES module source exporting encode/decode functions. */
  readonly source?: string;
  /** Export name of the encode function (default: "encode"). */
  readonly encode?: string;
  /** Export name of the decode function (default: "decode"). */
  readonly decode?: string;
  /**
   * Set when the module exports raw functions (encode returns a binary value
   * like `Uint8Array` or `ArrayBuffer` instead of `{ payload, transfer? }`).
   */
  readonly raw?: boolean;
};

export interface MessageCodec {
  /** Optional identifier surfaced in codec errors. */
  readonly name?: string;
  /** Encode one protocol message for the wire. */
  encode(message: unknown): EncodedMessage;
  /** Decode one wire payload back into a protocol message. */
  decode(payload: unknown): unknown;
  /** Forward caller-provided transfers when encode() does not return one. */
  readonly passthroughTransfer?: boolean;
  /** Worker-side module descriptor for module-backed codecs. */
  readonly worker?: WorkerCodecModule;
}

/** Validates a codec object supplied through public options. */
export function validateMessageCodec(codec: unknown): MessageCodec {
  if (!codec || typeof codec !== "object") {
    throw new TypeError("message codec must be an object with encode() and decode() functions");
  }

  const candidate = codec as Partial<MessageCodec>;
  if (typeof candidate.encode !== "function" || typeof candidate.decode !== "function") {
    throw new TypeError("message codec must provide encode() and decode() functions");
  }

  if (candidate.worker !== undefined) {
    const worker = candidate.worker as Partial<WorkerCodecModule> | null;
    if (!worker || typeof worker !== "object") {
      throw new TypeError("message codec worker must describe a module or source");
    }
    const hasModule = typeof worker.module === "string" && worker.module.length > 0;
    const hasSource = typeof worker.source === "string" && worker.source.length > 0;
    if (hasModule === hasSource) {
      throw new TypeError("message codec worker must set exactly one of module or source");
    }
    if (worker.encode !== undefined && typeof worker.encode !== "string") {
      throw new TypeError("message codec worker.encode must be a string export name");
    }
    if (worker.decode !== undefined && typeof worker.decode !== "string") {
      throw new TypeError("message codec worker.decode must be a string export name");
    }
  }

  return candidate as MessageCodec;
}

/** Encodes one protocol message and resolves its transfer list. @internal */
export function encodeWithCodec(
  codec: MessageCodec,
  message: unknown,
  passthroughTransfer: readonly Transferable[] = [],
): { payload: unknown; transfer: Transferable[] } {
  const encoded = codec.encode(message);

  if (
    !encoded ||
    typeof encoded !== "object" ||
    !Object.prototype.hasOwnProperty.call(encoded, "payload")
  ) {
    throw new TypeError(
      `Message codec "${codec.name ?? "custom"}" encode() must return { payload }.`,
    );
  }

  let transfer: Transferable[] = Array.isArray(encoded.transfer)
    ? [...encoded.transfer]
    : [];

  if (
    transfer.length === 0 &&
    codec.passthroughTransfer === true &&
    passthroughTransfer.length > 0
  ) {
    transfer = [...passthroughTransfer];
  }

  if (transfer.length > 1) {
    const seen = new Set<Transferable>();
    for (const item of transfer) {
      if (seen.has(item)) {
        throw new TypeError("message codec transfer list contains a transferable more than once");
      }
      seen.add(item);
    }
  }

  return { payload: encoded.payload, transfer };
}

/** Decodes one wire payload through the codec. @internal */
export function decodeWithCodec<T = unknown>(codec: MessageCodec, payload: unknown): T {
  return codec.decode(payload) as T;
}
