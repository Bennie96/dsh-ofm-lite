// Qoder 目录签名：WASM glue 与签名逻辑。
// 来源：vendor/channel-pack/src/qoder-wasm.ts（MIT，见 vendor/channel-pack/NOTICE.md）。
// 本文件为插件自有实现，不再依赖 pack.js，因此渠道包更新不会覆盖它。
import { readFileSync, readFileSync as readFileSync4 } from "node:fs"
import { fileURLToPath } from "node:url"

const WASM_PATH = fileURLToPath(new URL("../../vendor/channel-pack/qoder-auth-wasm.wasm", import.meta.url))
const COSY_VERSION = "1.1.49"
const IMPORT_MODULE = "./qoder_auth_wasm_bg.js"
function buildQoderInferPayload(ask, requestId = crypto.randomUUID()) {
  const isReasoning = ask.isReasoning ?? false;
  const text = ask.userText;
  const parameters = {};
  if (ask.maxTokens !== void 0) parameters.max_tokens = ask.maxTokens;
  if (ask.reasoningEffort !== void 0) {
    parameters.reasoning_effort = ask.reasoningEffort;
    parameters.enable_thinking = ask.reasoningEffort !== "none";
  }
  if (ask.contextWindow !== void 0) parameters.context_length = ask.contextWindow;
  const messages = [];
  for (const m of ask.history ?? []) {
    messages.push({
      role: m.role,
      content: m.content,
      ...m.tool_calls === void 0 ? {} : { tool_calls: m.tool_calls },
      ...m.tool_call_id === void 0 ? {} : { tool_call_id: m.tool_call_id }
    });
  }
  if (messages.length === 0) messages.push({ role: "user", content: text });
  return {
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    session_id: crypto.randomUUID(),
    stream: true,
    chat_task: "FREE_INPUT",
    chat_context: {
      text,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: ask.modelKey, is_reasoning: isReasoning },
        originalContent: text
      },
      chatPrompt: "",
      imageUrls: null
    },
    is_reply: true,
    is_retry: false,
    source: 1,
    version: "3",
    agent_id: "agent_common",
    task_id: "common",
    session_type: ask.sessionType ?? "qodercli",
    aliyun_user_type: "",
    model_config: {
      key: ask.modelKey,
      // 官方 `Uyc()` 的 model_config 有 **10 个字段**，此处逐项对齐
      // （早期只传 6 个）。
      display_name: ask.displayName ?? "",
      model: "",
      format: ask.format ?? "openai",
      is_vl: ask.isVl ?? true,
      is_reasoning: isReasoning,
      api_key: "",
      url: "",
      source: ask.source ?? "system",
      max_input_tokens: ask.maxInputTokens ?? ask.contextWindow ?? 2e5
    },
    custom_model: null,
    system: ask.systemText ? [{ type: "text", text: ask.systemText }] : [],
    messages,
    // ⚠️ **必须把调用方的工具定义真的发出去**：它是**顶层** `tools`
    // （客户端源码 `tools: o?.tools ?? []`）。早期硬编码 `[]` 让模型拿不到
    // 任何函数 schema，只能用正文里的 XML 文本臆造工具调用 ——
    // 用户报障「qwen3.8-flash 执行任务出现任务调用 xml 泄露任务终止」。
    // 无工具时是**空数组**而非缺字段（与客户端一致）。
    tools: ask.tools ?? [],
    parameters,
    // `business` 决定服务端路由（`sec_scan` → 安全池，其余 → 默认池）。
    ...ask.business === void 0 ? {} : { business: ask.business }
  };
}
var gluePromise = null;
async function getGlue() {
  gluePromise ??= createGlue();
  return gluePromise;
}
async function createGlue() {
  const bytes = readFileSync4(WASM_PATH);
  const module = await WebAssembly.compile(bytes);
  let exports = {};
  let cachedHeap = null;
  let cachedView = null;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  const encoder = new TextEncoder();
  const heap = () => {
    if (cachedHeap === null || cachedHeap.byteLength === 0) {
      cachedHeap = new Uint8Array(exports.memory.buffer);
    }
    return cachedHeap;
  };
  const view = () => {
    if (cachedView === null || cachedView.buffer !== exports.memory.buffer) {
      cachedView = new DataView(exports.memory.buffer);
    }
    return cachedView;
  };
  const readString6 = (ptr, len) => decoder.decode(heap().subarray(ptr >>> 0, (ptr >>> 0) + len));
  const objects = new Array(1024).fill(void 0);
  objects.push(void 0, null, true, false);
  let firstFree = objects.length;
  const heapObject = (index) => objects[index];
  const pushObject = (value) => {
    if (firstFree === objects.length) objects.push(objects.length + 1);
    const index = firstFree;
    firstFree = objects[index];
    objects[index] = value;
    return index;
  };
  const takeObject = (index) => {
    const value = heapObject(index);
    if (index >= 1028) {
      objects[index] = firstFree;
      firstFree = index;
    }
    return value;
  };
  let lastLength = 0;
  const writeString = (text) => {
    const encoded = encoder.encode(text);
    const ptr = exports.__wbindgen_export2(encoded.length, 1) >>> 0;
    heap().subarray(ptr, ptr + encoded.length).set(encoded);
    lastLength = encoded.length;
    return ptr;
  };
  const callString = (invoke) => {
    let ptr = 0;
    let len = 0;
    const stack = exports.__wbindgen_add_to_stack_pointer(-16);
    try {
      invoke(stack);
      const v = view();
      ptr = v.getInt32(stack + 0, true);
      len = v.getInt32(stack + 4, true);
      const isError = v.getInt32(stack + 12, true);
      if (isError) throw takeObject(v.getInt32(stack + 8, true));
      return readString6(ptr, len);
    } finally {
      exports.__wbindgen_add_to_stack_pointer(16);
      if (ptr) exports.__wbindgen_export4(ptr, len, 1);
    }
  };
  const callPointer = (invoke) => {
    const stack = exports.__wbindgen_add_to_stack_pointer(-16);
    try {
      invoke(stack);
      const v = view();
      const ptr = v.getInt32(stack + 0, true);
      const isError = v.getInt32(stack + 8, true);
      if (isError) throw takeObject(v.getInt32(stack + 4, true));
      return ptr;
    } finally {
      exports.__wbindgen_add_to_stack_pointer(16);
    }
  };
  const guard = (fn, args) => {
    try {
      fn(...args);
    } catch (error) {
      exports.__wbindgen_export(pushObject(error));
    }
  };
  const imports = {
    __wbindgen_object_drop_ref: (a) => takeObject(a),
    __wbindgen_object_clone_ref: (a) => pushObject(heapObject(a)),
    __wbindgen_cast_0000000000000001: (a, e) => pushObject(heap().subarray(a >>> 0, (a >>> 0) + e)),
    __wbindgen_cast_0000000000000002: (a, e) => pushObject(readString6(a, e)),
    __wbg_set_08463b1df38a7e29: (a, e, t) => pushObject(heapObject(a).set(heapObject(e), heapObject(t))),
    // ⚠️ 这两个签名**方向相反**：一个写 wasm 内存，一个调 JS 对象。
    // 写反会得到 Rust panic `unreachable`。
    __wbg_getRandomValues_d49329ff89a07af1: (...a) => guard((x, y) => {
      globalThis.crypto.getRandomValues(heap().subarray(x >>> 0, (x >>> 0) + y));
    }, a),
    __wbg_getRandomValues_c44a50d8cfdaebeb: (...a) => guard((x, y) => {
      ;
      heapObject(x).getRandomValues(heapObject(y));
    }, a),
    __wbg_crypto_38df2bab126b63dc: (a) => pushObject(heapObject(a).crypto),
    __wbg_process_44c7a14e11e9f69e: (a) => pushObject(heapObject(a).process),
    __wbg_versions_276b2795b1c6a219: (a) => pushObject(heapObject(a).versions),
    __wbg_node_84ea875411254db1: (a) => pushObject(heapObject(a).node),
    __wbg_require_b4edbdcf3e2a1ef0: (...a) => guard(() => pushObject(module), a),
    __wbg_msCrypto_bd5a034af96bcba6: (a) => pushObject(heapObject(a).msCrypto),
    __wbg_randomFillSync_6c25eac9869eb53c: (...a) => guard((x, y) => {
      ;
      heapObject(x).randomFillSync(takeObject(y));
    }, a),
    __wbg_call_d578befcc3145dee: (...a) => guard((fn, self, arg) => {
      const target = heapObject(fn);
      pushObject(target.call(heapObject(self), heapObject(arg)));
    }, a),
    __wbg_new_with_length_9cedd08484b73942: (a) => pushObject(new Uint8Array(a >>> 0)),
    __wbg_length_0c32cb8543c8e4c8: (a) => heapObject(a).length,
    __wbg_prototypesetcall_3e05eb9545565046: (a, e, t) => {
      Uint8Array.prototype.set.call(heap().subarray(a >>> 0, (a >>> 0) + e), heapObject(t));
    },
    __wbg_subarray_0f98d3fb634508ad: (a, e, t) => pushObject(heapObject(a).subarray(e >>> 0, t >>> 0)),
    __wbg_new_99cabae501c0a8a0: () => pushObject(/* @__PURE__ */ new Map()),
    __wbg_now_88621c9c9a4f3ffc: () => Date.now(),
    __wbg_static_accessor_GLOBAL_THIS_a1248013d790bf5f: () => pushObject(globalThis),
    __wbg_static_accessor_GLOBAL_f2e0f995a21329ff: () => pushObject(globalThis),
    __wbg_static_accessor_SELF_24f78b6d23f286ea: () => globalThis.self === void 0 ? 0 : pushObject(globalThis.self),
    __wbg_static_accessor_WINDOW_59fd959c540fe405: () => globalThis.window === void 0 ? 0 : pushObject(globalThis.window),
    __wbg___wbindgen_throw_81fc77679af83bc6: (p, l) => {
      throw new Error(readString6(p, l));
    },
    __wbg_Error_2e59b1b37a9a34c3: (p, l) => pushObject(new Error(readString6(p, l))),
    __wbg___wbindgen_is_object_40c5a80572e8f9d3: (id) => {
      const v = heapObject(id);
      return typeof v === "object" && v !== null;
    },
    __wbg___wbindgen_is_string_b29b5c5a8065ba1a: (id) => typeof heapObject(id) === "string",
    __wbg___wbindgen_is_function_49868bde5eb1e745: (id) => typeof heapObject(id) === "function",
    __wbg___wbindgen_is_undefined_c0cca72b82b86f4d: (id) => heapObject(id) === void 0
  };
  const instance = await WebAssembly.instantiate(module, { [IMPORT_MODULE]: imports });
  exports = instance.exports;
  return {
    exports,
    heap,
    view,
    readString: readString6,
    writeString,
    lastLength: () => lastLength,
    heapObject,
    pushObject,
    takeObject,
    callString,
    callPointer
  };
}
async function generateRuntimeAuthFields(user) {
  const g = await getGlue();
  const payload = JSON.stringify({
    uid: user.uid,
    security_oauth_token: user.securityOauthToken,
    organization_id: user.organizationId ?? "",
    organization_tags: user.organizationTags ?? [],
    data_policy_agreed: user.dataPolicyAgreed ?? false
  });
  const raw = g.callString((stack) => {
    const a = g.writeString(payload);
    g.exports.generate_runtime_auth_fields(stack, a, g.lastLength());
  });
  return JSON.parse(raw);
}
var QoderEncryptedInfer = class _QoderEncryptedInfer {
  constructor(g, context, metadata, host) {
    this.g = g;
    this.context = context;
    this.metadata = metadata;
    this.host = host;
  }
  /** 创建客户端（会调 WASM 构造 `QoderContext`）。 */
  static async create(options) {
    const g = await getGlue();
    const fields = await generateRuntimeAuthFields(options.user);
    const version = options.clientVersion ?? COSY_VERSION;
    const userInfoJson = JSON.stringify({
      uid: options.user.uid,
      encrypt_user_info: fields.encrypt_user_info,
      key: fields.key,
      organization_id: options.user.organizationId ?? "",
      organization_tags: options.user.organizationTags ?? [],
      data_policy_agreed: options.user.dataPolicyAgreed ?? false
    });
    const context = g.callPointer((stack) => {
      const machine = g.writeString(options.machineId);
      const machineLen = g.lastLength();
      const ver = g.writeString(version);
      const verLen = g.lastLength();
      const info = g.writeString(userInfoJson);
      const infoLen = g.lastLength();
      const meta = g.writeString(JSON.stringify(options.metadata));
      const metaLen = g.lastLength();
      g.exports.qodercontext_new(stack, machine, machineLen, ver, verLen, info, infoLen, meta, metaLen);
    });
    return new _QoderEncryptedInfer(g, context, options.metadata, options.host);
  }
  /**
   * 构造加密推理请求（url / headers / body）。
   *
   * ⚠️ 返回的 `headers` **必须原样透传**：其中的 `Authorization` 是
   * WASM 生成的 `Bearer COSY.<载荷>.<签名>`。用普通 `Bearer <token>`
   * 覆盖会导致 `403 Signature invalid`。
   */
  prepareInfer(ask) {
    const g = this.g;
    const payload = buildQoderInferPayload(ask);
    const result = g.callPointer((stack) => {
      const host = g.writeString(this.host);
      const hostLen = g.lastLength();
      const body = g.writeString(JSON.stringify(payload));
      const bodyLen = g.lastLength();
      const key = g.writeString(ask.modelKey);
      const keyLen = g.lastLength();
      const source = g.writeString(ask.source ?? "system");
      const sourceLen = g.lastLength();
      g.exports.qodercontext_prepareInferRequest(
        stack,
        this.context,
        host,
        hostLen,
        body,
        bodyLen,
        key,
        keyLen,
        source,
        sourceLen
      );
    });
    const headerMap = g.takeObject(g.exports.requestresult_headers(result));
    const headers = {};
    if (headerMap instanceof Map) {
      for (const [k, v] of headerMap) headers[String(k)] = String(v);
    }
    const readResultString = (invoke) => {
      let out = "";
      const v = g.view();
      const stack = g.exports.__wbindgen_add_to_stack_pointer(-16);
      try {
        invoke(stack, result);
        const ptr = v.getInt32(stack + 0, true);
        const len = v.getInt32(stack + 4, true);
        out = ptr ? g.readString(ptr, len) : "";
      } finally {
        g.exports.__wbindgen_add_to_stack_pointer(16);
      }
      return out;
    };
    return {
      // ⚠️ 参数顺序：(栈指针, ptr) —— 与直觉相反
      url: readResultString((stack, ptr) => g.exports.requestresult_url(stack, ptr)),
      headers,
      body: readResultString((stack, ptr) => g.exports.requestresult_body(stack, ptr))
    };
  }
};
// vendor/channel-pack/src/qoder-catalog.ts
var QODER_CATALOG_PATH = "/algo/api/v2/model/list";
var QODER_CATALOG_TTL_MS = 10 * 60 * 1e3;
var qoderCatalogCache = /* @__PURE__ */ new Map();
function prepareQoderSignedRequest(client, options) {
  const g = client.g;
  const result = g.callPointer((stack) => {
    const endpoint = g.writeString(options.endpoint);
    const endpointLen = g.lastLength();
    const path = g.writeString(options.path);
    const pathLen = g.lastLength();
    const method = g.writeString(options.method ?? "GET");
    const methodLen = g.lastLength();
    const mode = g.writeString(options.mode ?? "auth");
    const modeLen = g.lastLength();
    let bodyPtr = 0;
    let bodyLen = 0;
    if (options.body !== undefined && options.body !== null) {
      bodyPtr = g.writeString(options.body);
      bodyLen = g.lastLength();
    }
    let headerPtr = 0;
    let headerLen = 0;
    if (options.headers !== undefined && options.headers !== null) {
      headerPtr = g.writeString(options.headers);
      headerLen = g.lastLength();
    }
    g.exports.qodercontext_prepareRequest(
      stack,
      client.context,
      endpoint,
      endpointLen,
      path,
      pathLen,
      method,
      methodLen,
      mode,
      modeLen,
      bodyPtr,
      bodyPtr === 0 ? 1 : 0,
      headerPtr,
      headerPtr === 0 ? 1 : 0
    );
  });
  const headerMap = g.takeObject(g.exports.requestresult_headers(result));
  const headers = {};
  if (headerMap instanceof Map) {
    for (const [key, value] of headerMap) headers[String(key)] = String(value);
  }
  const readResultString = (invoke) => {
    const view = g.view();
    const stack = g.exports.__wbindgen_add_to_stack_pointer(-16);
    try {
      invoke(stack, result);
      const ptr = view.getInt32(stack + 0, true);
      const len = view.getInt32(stack + 4, true);
      return ptr ? g.readString(ptr, len) : "";
    } finally {
      g.exports.__wbindgen_add_to_stack_pointer(16);
    }
  };
  return {
    url: readResultString((stack, ptr) => g.exports.requestresult_url(stack, ptr)),
    headers,
    body: readResultString((stack, ptr) => g.exports.requestresult_body(stack, ptr))
  };
}
function qoderContextWindow(record) {
  const config = record.context_config;
  if (typeof config === "object" && config !== null) {
    let max = 0;
    for (const entry of Object.values(config)) {
      const count = entry?.token_count;
      if (typeof count === "number" && count > max) max = count;
    }
    if (max > 0) return max;
  }
  const declared = record.max_input_tokens;
  if (typeof declared === "number" && declared > 0) return declared;
  return void 0;
}
function qoderEffortsFromCatalog(record) {
  const config = record.thinking_config;
  if (typeof config !== "object" || config === null) return void 0;
  const efforts = config.enabled?.efforts;
  if (typeof efforts !== "object" || efforts === null) return void 0;
  const levels = Object.keys(efforts).filter((level) => typeof level === "string" && level.length > 0);
  if (levels.length === 0) return void 0;
  const defaultLevel = levels.find((level) => efforts[level]?.is_default === true) ?? levels[0];
  const options = levels.map((level) => ({ level }));
  // Qoder 的 wire 档位没有 `max`：官方客户端把 `max` 发成 `xhigh`。
  const mapped = options.map((option) => ({ level: option.level, openclawLevel: option.level === "max" ? "xhigh" : option.level }));
  const seen = /* @__PURE__ */ new Set();
  const deduped = [];
  for (const option of mapped) {
    if (seen.has(option.openclawLevel)) continue;
    seen.add(option.openclawLevel);
    deduped.push(option);
  }
  if (config.disabled !== undefined) deduped.unshift({ level: "off", openclawLevel: "off" });
  return { options: deduped, defaultLevel };
}
function parseQoderCatalog(body) {
  const list = Array.isArray(body?.chat) ? body.chat : [];
  const models = [];
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null) continue;
    if (raw.enable === false) continue;
    if (typeof raw.status === "string" && raw.status !== "idle" && raw.status !== "ready" && raw.status !== "active") continue;
    const id = typeof raw.key === "string" ? raw.key.trim() : "";
    if (id.length === 0) continue;
    const name2 = typeof raw.display_name === "string" && raw.display_name.length > 0 ? raw.display_name : id;
    const model = { id, name: name2 };
    const contextWindow = qoderContextWindow(raw);
    if (contextWindow !== void 0) model.contextWindow = contextWindow;
    if (typeof raw.is_vl === "boolean") model.supportsImage = raw.is_vl;
    if (typeof raw.is_reasoning === "boolean") model.supportsThinking = raw.is_reasoning;
    if (typeof raw.price_factor === "number" && raw.price_factor > 0) model.costMultiplier = raw.price_factor;
    const thinkingConfig = qoderEffortsFromCatalog(raw);
    if (thinkingConfig !== void 0) model.thinkingConfig = thinkingConfig;
    models.push(model);
  }
  return models;
}
async function fetchQoderCatalog(product, credential) {
  // 国际版与 CN 的算法网关不一定同域：CN 的 `api3.qoder.com.cn` 实测证书
  // 只覆盖 `*.qoder.sh`，故失败后回退到 `api3.qoder.sh` 再试一次。
  const bases = [...new Set([product.catalogBase, "https://api3.qoder.sh"].filter((value) => typeof value === "string" && value.length > 0))];
  for (const base of bases) {
    try {
      const client = await QoderEncryptedInfer.create({
        user: {
          uid: credential.uid,
          securityOauthToken: credential.security_oauth_token ?? credential.access_token
        },
        machineId: credential.machine_id,
        metadata: { ...product.clientMetadata },
        host: base
      });
      const signed = prepareQoderSignedRequest(client, {
        endpoint: base,
        path: QODER_CATALOG_PATH,
        method: "GET",
        mode: "auth"
      });
      const response = await fetch(signed.url, {
        method: "GET",
        headers: { accept: "application/json", ...signed.headers },
        signal: AbortSignal.timeout(3e4)
      });
      if (!response.ok) continue;
      const models = parseQoderCatalog(await response.json());
      if (models.length > 0) return models;
    } catch {
      /* 换下一个网关 */
    }
  }
  return [];
}



// 只暴露目录读取需要的最小接口；wasm 缓冲区不回收（每次调用泄漏几十字节，
// 目录 10 分钟一次，可忽略 —— 2.8.9 的 freeString 会让人工构造的调用直接 abort）。
export { QoderEncryptedInfer, prepareQoderSignedRequest, parseQoderCatalog, fetchQoderCatalog }

