/*!
 * rich-core.js — 图文密语（富文本 + 图片）口令加密容器
 * ------------------------------------------------------------------
 * 容器格式 RTCE v1
 *   [0..3]   魔数 "RTCE"
 *   [4]      版本 1
 *   [5]      标志位 bit0 = payload 是否 gzip
 *   [6..7]   保留
 *   [8..11]  PBKDF2 迭代次数 (uint32 BE, 100000 ~ 4000000)
 *   [12..27] salt 16B
 *   [28..39] nonce 12B（AES-GCM）
 *   [40..47] payload 长度 (uint64 BE，gzip 后)
 *   [48..]   AES-256-GCM 密文 || 16B tag
 *
 * 密钥：PBKDF2-HMAC-SHA256(口令, salt, iterations) -> 32B
 * 认证：header 作为 AAD 绑定进 GCM；任何头字段被改动都会解密失败
 * 明文：JSON { v, createdAt, title, html }（html 为白名单净化后的富文本）
 *
 * 设计目标：纯本地、无服务器、无有效期、文本和图片同一个密文。
 * 浏览器里挂到 window.RichCipher；Node 里走 module.exports（便于测试）。
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.RichCipher = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    var MAGIC = [0x52, 0x54, 0x43, 0x45]; // RTCE
    var VERSION = 1;
    var HEADER_LEN = 48;
    var TAG_LEN = 16;
    var DEFAULT_ITER = 600000;
    var MIN_ITER = 100000;
    var MAX_ITER = 4000000;
    var MAX_INPUT = 128 * 1024 * 1024;   // 明文 HTML 上限
    var MAX_PAYLOAD = 256 * 1024 * 1024; // 压缩后 / 解压后上限
    var FLAG_GZIP = 1;
    var TEXT_PREFIX = 'RTCE1:';

    var encoder = new TextEncoder();
    var decoder = new TextDecoder();

    /* ---------------- 基础工具 ---------------- */

    function hasCompression() {
        return typeof CompressionStream !== 'undefined'
            && typeof DecompressionStream !== 'undefined'
            && typeof Blob !== 'undefined'
            && typeof Response !== 'undefined';
    }

    function toBytes(input) {
        if (input instanceof Uint8Array) return input;
        if (input instanceof ArrayBuffer) return new Uint8Array(input);
        if (input && input.buffer instanceof ArrayBuffer) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        throw new Error('无法识别的数据');
    }

    function concatBytes(a, b) {
        var out = new Uint8Array(a.length + b.length);
        out.set(a, 0);
        out.set(b, a.length);
        return out;
    }

    function bytesToBase64(bytes) {
        var CHUNK = 0x8000;
        var s = '';
        for (var i = 0; i < bytes.length; i += CHUNK) {
            s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        return btoa(s);
    }

    function base64ToBytes(b64) {
        var bin = atob(b64);
        var out = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    function clampIterations(n) {
        n = Math.floor(Number(n) || 0);
        if (!n) n = DEFAULT_ITER;
        return Math.max(MIN_ITER, Math.min(MAX_ITER, n));
    }

    function normalizePassword(pwd) {
        if (typeof pwd !== 'string' || !pwd) throw new Error('口令不能为空');
        return pwd.normalize ? pwd.normalize('NFC') : pwd;
    }

    async function gzip(bytes) {
        var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    async function gunzip(bytes) {
        var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    async function deriveKey(password, salt, iterations) {
        var baseKey = await crypto.subtle.importKey(
            'raw', encoder.encode(normalizePassword(password)), 'PBKDF2', false, ['deriveKey']
        );
        return crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
            baseKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    }

    /* ---------------- 富文本白名单净化 ---------------- */

    var ALLOWED = {
        P: [], DIV: [], BR: [], B: [], STRONG: [], I: [], EM: [], U: [], S: [], STRIKE: [],
        H1: [], H2: [], H3: [], H4: [], BLOCKQUOTE: [], PRE: [], CODE: [],
        UL: [], OL: [], LI: [], SPAN: [], HR: [], A: ['href'], IMG: ['src', 'alt', 'width', 'height'],
        FIGURE: [], FIGCAPTION: [],
        TABLE: [], THEAD: [], TBODY: [], TR: [], TD: ['colspan', 'rowspan'], TH: ['colspan', 'rowspan']
    };
    // 整棵删除（保留文字也没意义 / 危险）
    var DROP = {
        SCRIPT: 1, STYLE: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, LINK: 1, META: 1, BASE: 1,
        FORM: 1, INPUT: 1, TEXTAREA: 1, BUTTON: 1, SELECT: 1, OPTION: 1,
        VIDEO: 1, AUDIO: 1, SOURCE: 1, TRACK: 1, SVG: 1, MATH: 1, TEMPLATE: 1, NOSCRIPT: 1, CANVAS: 1
    };
    var IMG_SRC_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
    var IMG_REF_RE = /^rtce-blob:[0-9a-f]{32}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.(?:png|jpeg|webp|gif)$/i;
    var HREF_RE = /^(?:https?:\/\/|mailto:)/i;

    function cleanAttrs(el, tag, out) {
        var allowed = ALLOWED[tag];
        if (!allowed) return;
        for (var i = 0; i < allowed.length; i++) {
            var name = allowed[i];
            var val = el.getAttribute(name);
            if (val == null) continue;
            if (tag === 'IMG' && name === 'src') {
                val = String(val).trim();
                if (val.length > 48 * 1024 * 1024) continue;
                if (!IMG_SRC_RE.test(val) && !IMG_REF_RE.test(val)) continue;
                out.setAttribute('src', val.replace(/\s+/g, ''));
            } else if (tag === 'IMG' && (name === 'width' || name === 'height')) {
                var n = parseInt(val, 10);
                if (isFinite(n) && n > 0 && n <= 20000) out.setAttribute(name, String(n));
            } else if (tag === 'IMG' && name === 'alt') {
                out.setAttribute('alt', String(val).slice(0, 300));
            } else if (tag === 'TD' || tag === 'TH') {
                var span = parseInt(val, 10);
                if (isFinite(span) && span > 0 && span <= 50) out.setAttribute(name, String(span));
            }
        }
        if (tag === 'A') {
            var href = String(el.getAttribute('href') || '').trim();
            if (HREF_RE.test(href)) {
                out.setAttribute('href', href);
                out.setAttribute('target', '_blank');
                out.setAttribute('rel', 'noopener noreferrer');
            }
        }
    }

    function rebuild(node, doc, outParent) {
        if (node.nodeType === 3) { // text
            outParent.appendChild(doc.createTextNode(node.nodeValue));
            return;
        }
        if (node.nodeType !== 1) return; // 注释等一律丢弃
        var tag = node.tagName ? node.tagName.toUpperCase() : '';
        if (DROP[tag]) return;
        if (!ALLOWED[tag]) { // 未知标签：拆掉外壳保留内容
            for (var i = 0; i < node.childNodes.length; i++) rebuild(node.childNodes[i], doc, outParent);
            return;
        }
        var el = doc.createElement(tag);
        cleanAttrs(node, tag, el);
        if (tag === 'IMG' && !el.getAttribute('src')) return; // 非法图片源直接丢
        for (var j = 0; j < node.childNodes.length; j++) rebuild(node.childNodes[j], doc, el);
        outParent.appendChild(el);
    }

    /**
     * 净化富文本 HTML。浏览器里用 DOMParser 重建；Node 下原样返回（测试用）。
     * 输入端和输出端都会调用：既防止写入 <script>，也防止解密恶意文件时执行脚本。
     */
    function sanitizeHtml(html) {
        var src = String(html == null ? '' : html);
        if (typeof DOMParser === 'undefined' || typeof document === 'undefined') return src;
        var parsed = new DOMParser().parseFromString(src, 'text/html');
        var container = document.createElement('div');
        var body = parsed.body;
        for (var i = 0; i < body.childNodes.length; i++) rebuild(body.childNodes[i], document, container);
        return container.innerHTML;
    }

    /* ---------------- 加密 / 解密 ---------------- */

    /**
     * @param {string} html 富文本
     * @param {string} password 口令
     * @param {{title?:string, iterations?:number, compress?:boolean}} [opts]
     * @returns {Promise<Uint8Array>} 容器字节
     */
    async function encrypt(html, password, opts) {
        opts = opts || {};
        if (typeof html !== 'string' || !html.trim()) throw new Error('内容为空');
        var safe = sanitizeHtml(html);
        var payload = {
            v: VERSION,
            createdAt: new Date().toISOString(),
            title: String(opts.title || '').slice(0, 200),
            html: safe
        };
        var json = encoder.encode(JSON.stringify(payload));
        if (json.length > MAX_INPUT) throw new Error('内容过大（上限 128MB）');

        var useGzip = hasCompression() && opts.compress !== false;
        var body = useGzip ? await gzip(json) : json;
        if (body.length > MAX_PAYLOAD) throw new Error('内容压缩后仍然过大');

        var iterations = clampIterations(opts.iterations || DEFAULT_ITER);
        var salt = crypto.getRandomValues(new Uint8Array(16));
        var nonce = crypto.getRandomValues(new Uint8Array(12));

        var header = new Uint8Array(HEADER_LEN);
        header[0] = MAGIC[0]; header[1] = MAGIC[1]; header[2] = MAGIC[2]; header[3] = MAGIC[3];
        header[4] = VERSION;
        header[5] = useGzip ? FLAG_GZIP : 0;
        var view = new DataView(header.buffer);
        view.setUint32(8, iterations, false);
        header.set(salt, 12);
        header.set(nonce, 28);
        view.setBigUint64(40, BigInt(body.length), false);

        var key = await deriveKey(password, salt, iterations);
        var cipher = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: nonce, additionalData: header, tagLength: 128 },
            key,
            body
        );
        return concatBytes(header, new Uint8Array(cipher));
    }

    /**
     * @param {Uint8Array|ArrayBuffer} bytes
     * @param {string} password
     * @returns {Promise<{html:string,title:string,createdAt:string,iterations:number,compressed:boolean}>}
     */
    async function decrypt(bytes, password) {
        var buf = toBytes(bytes);
        if (buf.length < HEADER_LEN + TAG_LEN) throw new Error('文件不完整');
        if (buf[0] !== MAGIC[0] || buf[1] !== MAGIC[1] || buf[2] !== MAGIC[2] || buf[3] !== MAGIC[3]) {
            throw new Error('不是 RTCE 密文文件');
        }
        if (buf[4] !== VERSION) throw new Error('密文版本不支持（v' + buf[4] + '）');
        var flags = buf[5];
        if (flags & ~FLAG_GZIP) throw new Error('密文标志位异常');

        var view = new DataView(buf.buffer, buf.byteOffset, HEADER_LEN);
        var iterations = view.getUint32(8, false);
        if (iterations < MIN_ITER || iterations > MAX_ITER) throw new Error('密文头部参数异常');
        var salt = buf.subarray(12, 28);
        var nonce = buf.subarray(28, 40);
        var payloadLen = Number(view.getBigUint64(40, false));
        if (payloadLen > MAX_PAYLOAD) throw new Error('密文过大');
        if (buf.length - HEADER_LEN - TAG_LEN !== payloadLen) throw new Error('密文长度与头部不一致');

        var key = await deriveKey(password, salt, iterations);
        var plain;
        try {
            plain = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: nonce, additionalData: buf.subarray(0, HEADER_LEN), tagLength: 128 },
                key,
                buf.subarray(HEADER_LEN)
            );
        } catch (e) {
            throw new Error('口令错误，或文件已损坏');
        }
        var body = new Uint8Array(plain);
        if (flags & FLAG_GZIP) {
            if (!hasCompression()) throw new Error('当前浏览器不支持解压（需要 Chrome/Edge 103+）');
            body = await gunzip(body);
        }
        if (body.length > MAX_PAYLOAD) throw new Error('解压后内容过大');

        var obj;
        try { obj = JSON.parse(decoder.decode(body)); }
        catch (e) { throw new Error('内容解析失败'); }
        if (!obj || obj.v !== VERSION) throw new Error('内容版本不支持');

        return {
            html: sanitizeHtml(String(obj.html || '')),
            title: String(obj.title || ''),
            createdAt: String(obj.createdAt || ''),
            iterations: iterations,
            compressed: !!(flags & FLAG_GZIP)
        };
    }

    /* ---------------- 图片引用：本地加密 → 云端只存密文块 ---------------- */

    var MIME_TO_TOKEN = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/webp': 'webp', 'image/gif': 'gif' };
    var TOKEN_TO_MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

    function toB64Url(bytes) {
        return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function fromB64Url(str) {
        var s = String(str).replace(/-/g, '+').replace(/_/g, '/');
        while (s.length % 4) s += '=';
        return base64ToBytes(s);
    }

    function randomHex(n) {
        var b = crypto.getRandomValues(new Uint8Array(n));
        var out = '';
        for (var i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
        return out;
    }

    /**
     * 加密一张图片，返回 { id, cipher, mime, ref }。
     * id 由客户端生成（32 hex），作为 GCM 的 AAD 绑定密文块，防止调包。
     */
    async function encryptImage(bytes, mime) {
        var token = MIME_TO_TOKEN[String(mime || '').toLowerCase()];
        if (!token) throw new Error('不支持的图片格式');
        var data = toBytes(bytes);
        var id = randomHex(16);
        var keyBytes = crypto.getRandomValues(new Uint8Array(32));
        var iv = crypto.getRandomValues(new Uint8Array(12));
        var key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
        var ct = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: iv, additionalData: encoder.encode(id), tagLength: 128 },
            key,
            data
        );
        return {
            id: id,
            cipher: new Uint8Array(ct),
            mime: TOKEN_TO_MIME[token],
            ref: 'rtce-blob:' + id + '.' + toB64Url(keyBytes) + '.' + toB64Url(iv) + '.' + token
        };
    }

    function parseImageRef(ref) {
        var m = /^rtce-blob:([0-9a-f]{32})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{16})\.(png|jpeg|webp|gif)$/i.exec(String(ref || ''));
        if (!m) return null;
        var token = m[4].toLowerCase();
        return { id: m[1], key: m[2], iv: m[3], token: token, mime: TOKEN_TO_MIME[token] };
    }

    async function decryptImage(ref, cipherBytes) {
        var p = parseImageRef(ref);
        if (!p) throw new Error('图片引用无效');
        var keyBytes = fromB64Url(p.key);
        var iv = fromB64Url(p.iv);
        if (keyBytes.length !== 32 || iv.length !== 12) throw new Error('图片密钥无效');
        var key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
        var plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: iv, additionalData: encoder.encode(p.id), tagLength: 128 },
            key,
            toBytes(cipherBytes)
        );
        return { bytes: new Uint8Array(plain), mime: p.mime };
    }

    function isImageRef(src) {
        return IMG_REF_RE.test(String(src || ''));
    }

    /* ---------------- 文本形态（便于聊天粘贴） ---------------- */

    function toText(bytes) {
        var b64 = bytesToBase64(toBytes(bytes));
        return TEXT_PREFIX + b64.replace(/(.{76})/g, '$1\n');
    }

    function fromText(str) {
        var s = String(str == null ? '' : str).trim();
        var m = s.match(/^RTCE1:([\s\S]*)$/i);
        var b64 = (m ? m[1] : s).replace(/[^A-Za-z0-9+/=]/g, '');
        if (!b64) throw new Error('没有识别到密文');
        try { return base64ToBytes(b64); }
        catch (e) { throw new Error('密文格式错误'); }
    }

    function looksLikeText(str) {
        return /^\s*RTCE1:/i.test(String(str || ''));
    }

    return {
        VERSION: VERSION,
        DEFAULT_ITER: DEFAULT_ITER,
        MIN_ITER: MIN_ITER,
        MAX_ITER: MAX_ITER,
        MAX_INPUT: MAX_INPUT,
        HEADER_LEN: HEADER_LEN,
        TEXT_PREFIX: TEXT_PREFIX,
        supportsCompression: hasCompression,
        encrypt: encrypt,
        decrypt: decrypt,
        encryptImage: encryptImage,
        decryptImage: decryptImage,
        parseImageRef: parseImageRef,
        isImageRef: isImageRef,
        toBase64: bytesToBase64,
        fromBase64: base64ToBytes,
        sanitizeHtml: sanitizeHtml,
        toText: toText,
        fromText: fromText,
        looksLikeText: looksLikeText
    };
});
