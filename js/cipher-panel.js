/* ==========================================================================
   繁体字通信 · 简洁版
   --------------------------------------------------------------------------
   · 输入框就是原来的输入框，只是可以粘贴/拖入图片
   · 图片先在本机用一次性密钥加密，上传成云端密文块
   · 密文里只留引用，所以密文仍然是一小段古汉字
   · 解密时按引用取回密文块，本地解密还原图片
   ========================================================================== */
(function () {
    'use strict';

    var MAX_HANZI_BYTES = 16000;              // 古文模式明文上限（服务器 100KB 请求体）
    var API_BASE = (window.CIPHER_API_BASE || 'https://tower-pc.tail3cd725.ts.net/other').replace(/\/+$/, '');
    var IMG_MAX_BYTES = 8 * 1024 * 1024;
    var TINY_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    var imageRefCache = new Map();

    var el = {};
    var state = { tab: 'encrypt', objectUrls: [] };

    var STEPS = [
        { key: 'request', label: '请求' },
        { key: 'negotiate', label: '协商' },
        { key: 'verify', label: '签名' },
        { key: 'session', label: '会话' },
        { key: 'generate', label: '生成' },
        { key: 'copy', label: '复制' }
    ];
    var chips = { encrypt: {}, decrypt: {} };
    var seenNegotiate = { encrypt: false, decrypt: false };
    var activeOp = null;

    /* ---------------- 工具 ---------------- */

    function $(id) { return document.getElementById(id); }

    function byteLen(str) { return new Blob([str]).size; }

    function fmtBytes(n) {
        if (!n && n !== 0) return '-';
        if (n < 1024) return n + ' B';
        if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
        return (n / 1048576).toFixed(2) + ' MB';
    }

    function esc(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function toast(msg) {
        if (typeof showToast === 'function') showToast(msg);
        else console.log(msg);
    }

    function setBusy(btn, busy, label) {
        if (!btn) return;
        if (busy) {
            btn.dataset.old = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> ' + (label || '处理中…');
        } else {
            btn.disabled = false;
            if (btn.dataset.old) btn.innerHTML = btn.dataset.old;
        }
    }

    function setBusyLabel(btn, label) {
        if (btn && btn.disabled) btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> ' + label;
    }

    /* ---------------- 顶部进度 ---------------- */

    function renderMeta(type) {
        var icon = el.metaIcon, step = el.metaStep, label = el.metaLabel, box = el.metaProgress;
        if (!box) return;

        var s = chips[type] || {};
        var total = STEPS.length;
        var anyFail = STEPS.some(function (x) { return s[x.key] === 'fail'; });
        var anyWarn = STEPS.some(function (x) { return s[x.key] === 'warn'; });
        var active = STEPS.filter(function (x) { return s[x.key] === 'active'; })[0];
        var failIdx = STEPS.map(function (x) { return s[x.key]; }).indexOf('fail');
        var done = STEPS.filter(function (x) { return s[x.key] === 'done' || s[x.key] === 'warn'; }).length;

        var iconHtml, stepText, labelText, cls = '';
        if (anyFail) {
            iconHtml = '<i class="fas fa-times-circle"></i>';
            stepText = (failIdx + 1) + '/' + total;
            labelText = STEPS[failIdx] ? STEPS[failIdx].label : '失败';
            cls = 'is-fail';
        } else if (done === total) {
            iconHtml = anyWarn ? '<i class="fas fa-exclamation-circle"></i>' : '<i class="fas fa-check-circle"></i>';
            stepText = total + '/' + total;
            labelText = '完成';
            cls = anyWarn ? 'is-warn' : 'is-success';
        } else if (active) {
            iconHtml = '<i class="fas fa-circle-notch fa-spin"></i>';
            stepText = (STEPS.map(function (x) { return x.key; }).indexOf(active.key) + 1) + '/' + total;
            labelText = active.label;
            cls = 'is-active';
        } else {
            iconHtml = '<i class="far fa-circle"></i>';
            stepText = '0/' + total;
            labelText = '未开始';
        }
        icon.innerHTML = iconHtml;
        step.textContent = stepText;
        label.textContent = labelText;
        box.classList.remove('is-active', 'is-success', 'is-fail', 'is-warn');
        if (cls) box.classList.add(cls);
    }

    function setChip(type, key, status) {
        chips[type][key] = status;
        if (state.tab === type) renderMeta(type);
    }

    function markDoneBefore(type, key) {
        var idx = STEPS.map(function (x) { return x.key; }).indexOf(key);
        if (idx < 0) return;
        for (var i = 0; i < idx; i++) {
            var k = STEPS[i].key;
            if (chips[type][k] !== 'fail' && chips[type][k] !== 'warn') chips[type][k] = 'done';
        }
    }

    function resetChips(type) {
        chips[type] = {};
        seenNegotiate[type] = false;
        if (state.tab === type) renderMeta(type);
    }

    function handleStatus(type, payload) {
        var msg = payload.message || '';
        var s = chips[type] || {};
        if (msg.indexOf('🔄') === 0 || msg.indexOf('⚠️ 会话过期') === 0) {
            seenNegotiate[type] = true;
            markDoneBefore(type, 'negotiate');
            setChip(type, 'negotiate', 'active');
        } else if (msg.indexOf('✅ Ed25519') === 0) {
            markDoneBefore(type, 'verify');
            setChip(type, 'verify', 'done');
            setChip(type, 'session', 'active');
        } else if (msg.indexOf('✅ ECDH') === 0) {
            markDoneBefore(type, 'session');
            setChip(type, 'session', 'done');
            setChip(type, 'generate', 'active');
        } else if (msg.indexOf('✅ 密文已生成') === 0 || msg.indexOf('✅ 解密成功') === 0) {
            markDoneBefore(type, 'generate');
            if (!seenNegotiate[type]) {
                setChip(type, 'negotiate', 'done');
                setChip(type, 'verify', 'done');
                setChip(type, 'session', 'done');
            }
            setChip(type, 'generate', 'done');
            setChip(type, 'copy', 'active');
        } else if (msg.indexOf('📋') === 0) {
            setChip(type, 'copy', 'done');
        } else if (msg.indexOf('⚠️ 自动复制') === 0) {
            setChip(type, 'copy', 'warn');
        } else if (msg.indexOf('❌') === 0) {
            var activeKey = STEPS.map(function (x) { return x.key; }).filter(function (k) { return s[k] === 'active'; })[0];
            if (activeKey) setChip(type, activeKey, 'fail');
        }
    }

    /* ---------------- 密钥窗口 ---------------- */

    function updateTimeWindow() {
        var d = new Date();
        var h = String(d.getHours()).padStart(2, '0');
        var block = Math.floor(d.getMinutes() / 10) * 10;
        var m = String(block).padStart(2, '0');
        var nextBlock = (block + 10) % 60;
        var nextH = block + 10 >= 60 ? String((d.getHours() + 1) % 24).padStart(2, '0') : h;
        var box = $('cipher-key-window');
        if (box) box.textContent = h + ':' + m + '→' + nextH + ':' + String(nextBlock).padStart(2, '0');
        var remaining = ((10 - (d.getMinutes() % 10)) * 60) - d.getSeconds();
        setTimeout(updateTimeWindow, (remaining + 1) * 1000);
    }

    /* ---------------- 输入框 ---------------- */

    function richHtml() {
        var raw = el.editor.innerHTML;
        return window.RichCipher ? RichCipher.sanitizeHtml(raw) : raw;
    }

    function hasContent() {
        var text = (el.editor.textContent || '').replace(/\u200b/g, '').trim();
        return !!text || !!el.editor.querySelector('img,hr,table');
    }

    function updateEncryptBtn() {
        el.encBtn.disabled = !hasContent();
    }

    function insertHtml(html) {
        el.editor.focus();
        try { document.execCommand('insertHTML', false, html); }
        catch (e) { el.editor.insertAdjacentHTML('beforeend', html); }
        updateEncryptBtn();
    }

    function insertImageFile(file) {
        if (!file) return;
        if (!/^image\/(png|jpe?g|webp|gif)$/i.test(file.type || '')) { toast('只支持 PNG / JPEG / WebP / GIF'); return; }
        if (file.size > 32 * 1024 * 1024) { toast('单张图片超过 32MB'); return; }
        var reader = new FileReader();
        reader.onload = function () {
            insertHtml('<img src="' + reader.result + '" alt="' + esc(file.name || '图片') + '">');
        };
        reader.onerror = function () { toast('图片读取失败'); };
        reader.readAsDataURL(file);
    }

    /* ---------------- 图片上云：本地加密 → 只传密文块 ---------------- */

    function dataUrlToImage(src) {
        var m = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([\s\S]+)$/i.exec(String(src || ''));
        if (!m) return null;
        try {
            var mime = m[1].toLowerCase().replace('image/jpg', 'image/jpeg');
            return { mime: mime, bytes: RichCipher.fromBase64(m[2].replace(/\s+/g, '')) };
        } catch (e) {
            return null;
        }
    }

    async function uploadBlob(id, cipher) {
        var res = await fetch(API_BASE + '/blob', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: id, data: RichCipher.toBase64(cipher) })
        });
        if (!res.ok) throw new Error('上传失败 HTTP ' + res.status);
        var j = await res.json().catch(function () { return null; });
        if (!j || j.id !== id) throw new Error('上传返回异常');
    }

    async function fetchBlob(id) {
        var res = await fetch(API_BASE + '/blob/' + id);
        if (res.status === 404) throw new Error('图片已过期或被清理');
        if (!res.ok) throw new Error('图片下载失败 HTTP ' + res.status);
        return new Uint8Array(await res.arrayBuffer());
    }

    async function externalizeImages(html, onProgress) {
        var div = document.createElement('div');
        div.innerHTML = html;
        var imgs = Array.prototype.slice.call(div.querySelectorAll('img'));
        for (var i = 0; i < imgs.length; i++) {
            var img = imgs[i];
            var src = img.getAttribute('src') || '';
            if (src.indexOf('rtce-blob:') === 0) continue;

            var cached = imageRefCache.get(src);
            if (cached) { img.setAttribute('src', cached); continue; }

            var parsed = dataUrlToImage(src);
            if (!parsed) { img.remove(); continue; }
            if (parsed.bytes.length > IMG_MAX_BYTES) throw new Error('单张图片超过 8MB，请先压缩');

            if (onProgress) onProgress('上传图片 ' + (i + 1) + '/' + imgs.length + '…');
            var enc = await RichCipher.encryptImage(parsed.bytes, parsed.mime);
            await uploadBlob(enc.id, enc.cipher);
            img.setAttribute('src', enc.ref);
            imageRefCache.set(src, enc.ref);
        }
        return div.innerHTML;
    }

    function releaseObjectUrls() {
        (state.objectUrls || []).forEach(function (u) {
            try { URL.revokeObjectURL(u); } catch (e) { }
        });
        state.objectUrls = [];
    }

    function prepareRefs(root) {
        var imgs = root.querySelectorAll('img[src^="rtce-blob:"]');
        for (var i = 0; i < imgs.length; i++) {
            var img = imgs[i];
            img.dataset.ref = img.getAttribute('src');
            img.setAttribute('src', TINY_GIF);
            img.classList.add('blob-pending');
        }
        return imgs.length;
    }

    async function hydrateRefs(root) {
        var imgs = Array.prototype.slice.call(root.querySelectorAll('img[data-ref]'));
        for (var i = 0; i < imgs.length; i++) {
            var img = imgs[i];
            var ref = img.dataset.ref;
            try {
                var parsed = RichCipher.parseImageRef(ref);
                if (!parsed) throw new Error('引用无效');
                var cipher = await fetchBlob(parsed.id);
                var out = await RichCipher.decryptImage(ref, cipher);
                var url = URL.createObjectURL(new Blob([out.bytes], { type: out.mime }));
                state.objectUrls.push(url);
                img.src = url;
                img.classList.remove('blob-pending');
                img.removeAttribute('data-ref');
            } catch (e) {
                console.warn('[Cipher] 图片加载失败', e);
                var ph = document.createElement('div');
                ph.className = 'cipher-img-failed';
                ph.textContent = '图片已失效：' + (e.message || '无法获取');
                img.replaceWith(ph);
            }
        }
    }

    /* ---------------- 加密 ---------------- */

    async function encryptServer(html, imgCount) {
        resetChips('encrypt');
        activeOp = 'encrypt';
        setChip('encrypt', 'request', 'done');
        setChip('encrypt', 'negotiate', 'active');

        var ciphertext;
        try {
            ciphertext = await CloudCipher.encrypt('RTCH1:' + html);
        } catch (e) {
            activeOp = null;
            setChip('encrypt', 'request', 'fail');
            console.error(e);
            toast('❌ 加密失败，请检查网络');
            return;
        }

        el.encOutput.textContent = ciphertext;
        el.modeBadge.textContent = imgCount ? '图文密文 · 古文' : '古文伪装';
        el.encResult.style.display = 'block';
        startDestroy('encrypt', 10);

        markDoneBefore('encrypt', 'generate');
        if (!seenNegotiate.encrypt) {
            setChip('encrypt', 'negotiate', 'done');
            setChip('encrypt', 'verify', 'done');
            setChip('encrypt', 'session', 'done');
        }
        setChip('encrypt', 'generate', 'done');
        setChip('encrypt', 'copy', 'active');
        activeOp = null;

        try {
            await navigator.clipboard.writeText(ciphertext);
            setChip('encrypt', 'copy', 'done');
            toast('✅ 密文已生成并复制');
        } catch (e2) {
            setChip('encrypt', 'copy', 'warn');
            toast('✅ 密文已生成，请手动复制');
        }
    }

    async function onEncrypt() {
        if (el.encBtn.disabled) return;
        if (!hasContent()) { toast('先输入内容或粘贴图片'); return; }

        var html = richHtml();
        var imgs = el.editor.querySelectorAll('img').length;

        el.encResult.style.display = 'none';
        setBusy(el.encBtn, true, imgs ? '上传图片…' : '加密中…');
        try {
            if (imgs > 0) {
                try {
                    html = await externalizeImages(html, function (msg) { setBusyLabel(el.encBtn, msg); });
                } catch (e) {
                    console.error(e);
                    toast('❌ 图片上传失败：' + e.message);
                    return;
                }
            }
            if (byteLen(html) > MAX_HANZI_BYTES) {
                toast('内容太长，请分批发送');
                return;
            }
            await encryptServer(html, imgs);
        } finally {
            setBusy(el.encBtn, false);
            updateEncryptBtn();
        }
    }

    /* ---------------- 解密 ---------------- */

    function renderRich(html) {
        releaseObjectUrls();
        var tmp = document.createElement('div');
        tmp.innerHTML = html;
        var refs = prepareRefs(tmp);
        el.decOutput.classList.add('is-rich');
        el.decOutput.innerHTML = '';
        while (tmp.firstChild) el.decOutput.appendChild(tmp.firstChild);
        el.decResult.style.display = 'block';
        if (refs > 0) hydrateRefs(el.decOutput);
    }

    function showDecryptError(msg) {
        releaseObjectUrls();
        el.decOutput.classList.remove('is-rich');
        el.decOutput.innerHTML = '<span class="cipher-error-text">' + esc(msg) + '</span>';
        el.decResult.style.display = 'block';
    }

    async function decryptServer(raw) {
        resetChips('decrypt');
        activeOp = 'decrypt';
        setChip('decrypt', 'request', 'done');
        setChip('decrypt', 'negotiate', 'active');

        var payload;
        try {
            payload = await CloudCipher.decrypt(raw);
        } catch (e) {
            activeOp = null;
            setChip('decrypt', 'request', 'fail');
            console.error(e);
            showDecryptError('解密失败：' + e.message);
            toast('❌ 解密失败');
            return;
        }

        var isRich = String(payload).indexOf('RTCH1:') === 0;
        var html = '';
        if (isRich) {
            html = window.RichCipher ? RichCipher.sanitizeHtml(payload.slice(6)) : payload.slice(6);
            renderRich(html);
        } else {
            el.decOutput.classList.remove('is-rich');
            el.decOutput.textContent = payload;
            el.decResult.style.display = 'block';
        }

        var refs = (html.match(/rtce-blob:/g) || []).length;
        el.decBadge.textContent = refs ? '图文密文 · 古文' : '古文密文';

        markDoneBefore('decrypt', 'generate');
        if (!seenNegotiate.decrypt) {
            setChip('decrypt', 'negotiate', 'done');
            setChip('decrypt', 'verify', 'done');
            setChip('decrypt', 'session', 'done');
        }
        setChip('decrypt', 'generate', 'done');
        setChip('decrypt', 'copy', 'done');
        activeOp = null;
        toast('✅ 解密成功');
        startDestroy('decrypt', 60);
    }

    async function decryptLegacy(raw) {
        var pwd = window.prompt('这是旧版 .rtce 密文，请输入口令');
        if (!pwd) return;
        try {
            var out = await RichCipher.decrypt(RichCipher.fromText(raw), pwd);
            renderRich(out.html);
            var refs = (out.html.match(/rtce-blob:/g) || []).length;
            el.decBadge.textContent = refs ? '图文密文 · 本地' : '本地密文';
            toast('✅ 解密成功');
            startDestroy('decrypt', 60);
        } catch (e) {
            showDecryptError(e.message || '解密失败');
            toast('❌ ' + (e.message || '解密失败'));
        }
    }

    function updateDecryptBtn() {
        el.decBtn.disabled = !(el.decInput.value || '').trim();
    }

    function onDecrypt() {
        var raw = el.decInput.value.trim();
        if (!raw) { toast('请粘贴密文'); return; }
        if (window.RichCipher && RichCipher.looksLikeText(raw)) {
            decryptLegacy(raw);
            return;
        }
        decryptServer(raw);
    }

    /* ---------------- 自动清除 ---------------- */

    var destroy = {
        encrypt: { interval: null, timeout: null },
        decrypt: { interval: null, timeout: null }
    };

    function destroyEls(type) {
        return type === 'encrypt'
            ? { bar: el.encDestroyBar, fill: el.encDestroyFill, count: el.encDestroyCount }
            : { bar: el.decDestroyBar, fill: el.decDestroyFill, count: el.decDestroyCount };
    }

    function stopDestroy(type) {
        var t = destroy[type];
        if (!t) return;
        if (t.interval) { clearInterval(t.interval); t.interval = null; }
        if (t.timeout) { clearTimeout(t.timeout); t.timeout = null; }
        var refs = destroyEls(type);
        if (refs.bar) refs.bar.style.display = 'none';
    }

    function startDestroy(type, total) {
        stopDestroy(type);
        var refs = destroyEls(type);
        if (!refs.bar || !refs.fill || !refs.count) return;

        var remain = total;
        refs.count.textContent = remain;
        refs.fill.style.width = '100%';
        refs.bar.style.display = 'flex';

        destroy[type].interval = setInterval(function () {
            remain--;
            if (remain < 0) remain = 0;
            refs.count.textContent = remain;
            refs.fill.style.width = (remain / total * 100) + '%';
            if (remain <= 0) {
                clearInterval(destroy[type].interval);
                destroy[type].interval = null;
            }
        }, 1000);

        destroy[type].timeout = setTimeout(function () {
            if (type === 'encrypt') {
                el.editor.innerHTML = '';
                updateEncryptBtn();
                stopDestroy('encrypt');
                toast('🔒 明文已自动清除');
            } else {
                el.decInput.value = '';
                el.decOutput.innerHTML = '';
                releaseObjectUrls();
                el.decResult.style.display = 'none';
                updateDecryptBtn();
                stopDestroy('decrypt');
                toast('🔒 密文与明文已自动清除');
            }
        }, total * 1000);
    }

    /* ---------------- 初始化 ---------------- */

    function bindEditor() {
        el.editor.addEventListener('input', function () {
            if (destroy.encrypt.timeout) stopDestroy('encrypt');
            updateEncryptBtn();
        });

        el.editor.addEventListener('paste', function (e) {
            var cd = e.clipboardData;
            if (!cd) return;
            var images = [];
            if (cd.items) {
                for (var i = 0; i < cd.items.length; i++) {
                    var it = cd.items[i];
                    if (it.kind === 'file' && /^image\//.test(it.type)) {
                        var f = it.getAsFile();
                        if (f) images.push(f);
                    }
                }
            }
            if (images.length) {
                e.preventDefault();
                images.forEach(insertImageFile);
                return;
            }
            var html = cd.getData('text/html');
            if (html) {
                e.preventDefault();
                insertHtml(window.RichCipher ? RichCipher.sanitizeHtml(html) : html);
                return;
            }
            var text = cd.getData('text/plain');
            if (text) {
                e.preventDefault();
                insertHtml(esc(text).replace(/\r\n|\r|\n/g, '<br>'));
            }
        });

        ['dragenter', 'dragover'].forEach(function (ev) {
            el.editor.addEventListener(ev, function (e) {
                e.preventDefault();
                el.editor.classList.add('dragover');
            });
        });
        ['dragleave', 'drop'].forEach(function (ev) {
            el.editor.addEventListener(ev, function (e) {
                if (ev === 'dragleave' && el.editor.contains(e.relatedTarget)) return;
                el.editor.classList.remove('dragover');
            });
        });
        el.editor.addEventListener('drop', function (e) {
            var dt = e.dataTransfer;
            if (!dt) return;
            e.preventDefault();
            var files = Array.prototype.slice.call(dt.files || []);
            files.filter(function (f) { return /^image\//.test(f.type); }).forEach(insertImageFile);
        });

        window.addEventListener('dragover', function (e) { e.preventDefault(); });
        window.addEventListener('drop', function (e) {
            if (!el.editor.contains(e.target)) e.preventDefault();
        });
    }

    function init() {
        el = {
            tabs: document.querySelectorAll('[data-cipher-tab]'),
            panels: { encrypt: $('cipher-encrypt-panel'), decrypt: $('cipher-decrypt-panel') },
            editor: $('cipher-encrypt-input'),
            encBtn: $('cipher-encrypt-btn'),
            encResult: $('cipher-encrypt-result-area'),
            encOutput: $('cipher-encrypt-output'),
            copyBtn: $('cipher-copy-btn'),
            modeBadge: $('cipher-mode-badge'),
            decInput: $('cipher-decrypt-input'),
            decBtn: $('cipher-decrypt-btn'),
            decResult: $('cipher-decrypt-result-area'),
            decOutput: $('cipher-decrypt-output'),
            decBadge: $('cipher-decrypt-badge'),
            pasteBtn: $('cipher-paste-btn'),
            metaProgress: $('cipher-meta-progress'),
            metaIcon: $('cipher-meta-icon'),
            metaStep: $('cipher-meta-step'),
            metaLabel: $('cipher-meta-label'),
            destroyBar: $('cipher-decrypt-destroy-bar'),
            destroyFill: $('cipher-decrypt-destroy-fill'),
            destroyCount: $('cipher-decrypt-destroy-count'),
            decDestroyBar: $('cipher-decrypt-destroy-bar'),
            decDestroyFill: $('cipher-decrypt-destroy-fill'),
            decDestroyCount: $('cipher-decrypt-destroy-count'),
            encDestroyBar: $('cipher-encrypt-destroy-bar'),
            encDestroyFill: $('cipher-encrypt-destroy-fill'),
            encDestroyCount: $('cipher-encrypt-destroy-count')
        };

        if (!el.editor || !el.encBtn) {
            console.warn('[Cipher] 面板节点缺失，跳过初始化');
            return;
        }

        if (typeof CloudCipher !== 'undefined' && CloudCipher.onStatus) {
            CloudCipher.onStatus(function (payload) {
                if (activeOp) handleStatus(activeOp, payload);
            });
        }

        el.tabs.forEach(function (btn) {
            btn.addEventListener('click', function () {
                el.tabs.forEach(function (b) { b.classList.remove('active'); });
                btn.classList.add('active');
                state.tab = btn.dataset.cipherTab;
                el.panels.encrypt.style.display = state.tab === 'encrypt' ? 'flex' : 'none';
                el.panels.decrypt.style.display = state.tab === 'decrypt' ? 'flex' : 'none';
                renderMeta(state.tab);
            });
        });

        bindEditor();

        el.encBtn.addEventListener('click', onEncrypt);
        el.decBtn.addEventListener('click', onDecrypt);

        el.decInput.addEventListener('input', function () {
            updateDecryptBtn();
            if (destroy.decrypt.timeout) stopDestroy('decrypt');
        });

        el.copyBtn.addEventListener('click', async function () {
            var text = el.encOutput.textContent || '';
            if (!text) return;
            try {
                await navigator.clipboard.writeText(text);
                toast('📋 已复制密文');
            } catch (e) {
                toast('复制失败，请手动选择复制');
            }
        });

        el.pasteBtn.addEventListener('click', async function () {
            try {
                var text = await navigator.clipboard.readText();
                if (text && text.trim()) {
                    el.decInput.value = text.trim();
                    updateDecryptBtn();
                } else {
                    toast('剪贴板为空');
                }
            } catch (e) {
                toast('无法读取剪贴板，请手动粘贴');
            }
        });

        updateTimeWindow();
        updateEncryptBtn();
        updateDecryptBtn();
        renderMeta('encrypt');
    }

    window.CipherPanel = { init: init };
})();
