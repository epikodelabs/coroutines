import type { DefinitionInternals } from "./definition";
import type { MessageCodec } from "../utils/codec";

/**
 * Internal bootstrap required by transpiled async/generator code inside worker
 * tasks and injected helper functions.
 */
const ASYNC_WORKER_BOOTSTRAP = `var __defProp=Object.defineProperty,__defProps=Object.defineProperties,__getOwnPropDescs=Object.getOwnPropertyDescriptors,__getOwnPropSymbols=Object.getOwnPropertySymbols,__hasOwnProp=Object.prototype.hasOwnProperty,__propIsEnum=Object.prototype.propertyIsEnumerable,__knownSymbol=(r,e)=>(e=Symbol[r])?e:Symbol.for("Symbol."+r),__defNormalProp=(r,e,o)=>e in r?__defProp(r,e,{enumerable:!0,configurable:!0,writable:!0,value:o}):r[e]=o,__spreadValues=(r,e)=>{for(var o in e||={})__hasOwnProp.call(e,o)&&__defNormalProp(r,o,e[o]);if(__getOwnPropSymbols)for(var o of __getOwnPropSymbols(e))__propIsEnum.call(e,o)&&__defNormalProp(r,o,e[o]);return r},__spreadProps=(r,e)=>__defProps(r,__getOwnPropDescs(e)),__async=(r,e,o)=>new Promise((t,n)=>{var a=r=>{try{s(o.next(r))}catch(e){n(e)}},p=r=>{try{s(o.throw(r))}catch(e){n(e)}},s=r=>r.done?t(r.value):Promise.resolve(r.value).then(a,p);s((o=o.apply(r,e)).next())}),__await=function(r,e){this[0]=r,this[1]=e},__asyncGenerator=(r,e,o)=>{var t=(r,e,n,a)=>{try{var p=o[r](e),s=(e=p.value)instanceof __await,l=p.done;Promise.resolve(s?e[0]:e).then(o=>s?t("return"===r?r:"next",e[1]?{done:o.done,value:o.value}:o,n,a):n({value:o,done:l})).catch(r=>t("throw",r,n,a))}catch(y){a(y)}},n=r=>a[r]=e=>new Promise((o,n)=>t(r,e,o,n)),a={};return o=o.apply(r,e),a[__knownSymbol("asyncIterator")] =()=>a,n("next"),n("throw"),n("return"),a};`;

const TRANSFER_WORKER_BOOTSTRAP = `
const __workerUtils = Object.freeze({
  transfer(value, ...transferables) {
    const seen = new Set();
    for (const item of transferables) {
      if (seen.has(item)) {
        throw new TypeError("transfer list contains the same transferable more than once");
      }
      seen.add(item);
    }

    return {
      __transferResult: true,
      value,
      transfer: transferables,
    };
  },
});`;

const NAMED_FUNCTION_DECLARATION_RE =
  /^(async\s+)?function(?:\s+[A-Za-z_$][\w$]*)\s*\(/;
const METHOD_SHORTHAND_RE =
  /^(async\s+)?([A-Za-z_$][\w$]*)\s*\(/;

const normalizeCallableSource = (fn: Function): string => {
  const source = fn.toString().trim();

  if (source.startsWith("function") || source.startsWith("async function")) {
    return source;
  }

  const methodMatch = METHOD_SHORTHAND_RE.exec(source);
  if (!methodMatch) {
    return source;
  }

  const [, asyncPrefix = "", name] = methodMatch;
  return source.replace(
    METHOD_SHORTHAND_RE,
    `${asyncPrefix}function ${name}(`,
  );
};

const serializeDependencyFunction = (fn: Function, index: number): string => {
  const source = normalizeCallableSource(fn);
  if (NAMED_FUNCTION_DECLARATION_RE.test(source)) {
    return source;
  }

  const bindingName = fn.name || `__helper${index}`;
  return `const ${bindingName} = ${source};`;
};

/**
 * Serializes helper and task functions for worker-script injection.
 */
export function serializeFunction(fn: Function): string {
  return normalizeCallableSource(fn);
}

/**
 * Derives the string representation of a definition from its function
 * source(s). This is the single source-of-truth for how `main` and
 * `functions` are turned into worker-transmittable code.
 */
export function serializeScript(script: Pick<DefinitionInternals, "main" | "functions">): {
  code: string;
  deps: string[];
} {
  return {
    code: script.main.toString(),
    deps: (script.functions || []).map((f, index) =>
      serializeDependencyFunction(f, index),
    ),
  };
}

const joinScriptSections = (sections: string[]): string =>
  sections
    .map((section) => section.trim())
    .filter((section) => section.length > 0)
    .join("\n\n");

const buildWorkerCodecSections = (
  codec?: MessageCodec,
): { importSection: string; bootstrap: string } => {
  if (!codec) {
    return { importSection: "", bootstrap: "" };
  }

  const worker = codec.worker;
  const raw = worker?.raw === true;
  let importSection = "";
  let encodeRef: string;
  let decodeRef: string;
  let serializedFunctions = "";

  if (worker) {
    const moduleUrl =
      worker.module ??
      `data:text/javascript;charset=utf-8,${encodeURIComponent(worker.source ?? "")}`;
    importSection = `import * as __messageCodecModule from ${JSON.stringify(moduleUrl)};`;
    encodeRef = `__messageCodecModule[${JSON.stringify(worker.encode ?? "encode")}]`;
    decodeRef = `__messageCodecModule[${JSON.stringify(worker.decode ?? "decode")}]`;
  } else {
    encodeRef = "__messageCodecRawEncode";
    decodeRef = "__messageCodecRawDecode";
    serializedFunctions = [
      `const __messageCodecRawEncode = (${serializeFunction(codec.encode)});`,
      `const __messageCodecRawDecode = (${serializeFunction(codec.decode)});`,
    ].join("\n");
  }

  const moduleCheck = worker
    ? `if (typeof ${encodeRef} !== "function" || typeof ${decodeRef} !== "function") {
  throw new TypeError("Message codec worker module must export encode and decode functions.");
}`
    : "";

  const bootstrap = [
    serializedFunctions,
    moduleCheck,
    `const __messageCodecIsRaw = ${raw ? "true" : "false"};
const __messageCodecPassthrough = ${codec.passthroughTransfer === true ? "true" : "false"};
const __messageCodecEncode = (message, passthroughTransfer) => {
  const encoded = ${encodeRef}(message);
  let payload;
  let transfer;
  if (__messageCodecIsRaw) {
    payload = encoded;
    transfer = [];
    if (payload instanceof ArrayBuffer) {
      transfer = [payload];
    } else if (ArrayBuffer.isView(payload)) {
      const buffer = payload.buffer;
      if (
        buffer instanceof ArrayBuffer &&
        payload.byteOffset === 0 &&
        payload.byteLength === buffer.byteLength
      ) {
        transfer = [buffer];
      }
    }
  } else {
    if (
      !encoded ||
      typeof encoded !== "object" ||
      !Object.prototype.hasOwnProperty.call(encoded, "payload")
    ) {
      throw new TypeError("Message codec encode() must return { payload }.");
    }
    payload = encoded.payload;
    transfer = Array.isArray(encoded.transfer) ? encoded.transfer.slice() : [];
  }
  if (
    transfer.length === 0 &&
    __messageCodecPassthrough &&
    passthroughTransfer &&
    passthroughTransfer.length > 0
  ) {
    transfer = passthroughTransfer.slice();
  }
  return { payload, transfer };
};
const __messageCodecDecode = (payload) => ${decodeRef}(payload);`,
  ]
    .filter((section) => section.length > 0)
    .join("\n");

  return { importSection, bootstrap };
};

/**
 * Builds a worker script from:
 * - an optional worker codec module import
 * - internal async bootstrap
 * - user-supplied helper snippets
 * - codec encode/decode bootstrap
 * - serialized helper functions
 * - the main task function
 * - the runtime wrapper
 *
 * The generated blob is executed as an ES module worker. Native module syntax
 * inside serialized task code, including absolute dynamic `import()`, is left
 * untouched and resolved by the browser.
 */
export function buildWorkerScript({
  helpers,
  main,
  functions,
  runtime,
  codec,
}: {
  helpers?: string[];
  main: Function;
  functions: Function[];
  runtime: string;
  codec?: MessageCodec;
}): string {
  const { importSection, bootstrap: codecBootstrap } = buildWorkerCodecSections(codec);
  const helperSections = [ASYNC_WORKER_BOOTSTRAP, TRANSFER_WORKER_BOOTSTRAP, ...(helpers || [])];
  const dependencySection = functions
    .map((fn, index) => serializeDependencyFunction(fn, index))
    .join("\n");
  const mainSection = `const __mainTask = ${serializeFunction(main)};`;

  return joinScriptSections([
    importSection,
    ...helperSections,
    codecBootstrap,
    dependencySection,
    mainSection,
    runtime,
  ]);
}