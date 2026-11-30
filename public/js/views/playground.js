/* 接口游乐场（SPA 视图）—— 凭用户 + slug 调用托管地址，支持流式与错误态 */
const A = window.VeilAPI;
const U = window.VeilUI;

const DEFAULT_MODEL = 'gpt-4o-mini';
const HISTORY_MAX = 20;

const ERR_HINT = {
  401: '口令或地址不对（slug 不匹配，或这条 Key 已过期）',
  403: '额度用尽，或这个地址被拒绝',
  404: '这个托管地址不存在（或上游返回的是网页而不是接口）',
  429: '请求太频繁',
  502: '上游不可用',
  503: '中继暂时不可用'
};

// 中继会把「上游返回 HTML」拦成 404 not_an_ai_endpoint，这里单独给一句更好懂的提示
const ERR_CODE_HINT = {
  not_an_ai_endpoint: '上游返回的是网页，不是 AI 接口；请检查这条 Key 的上游地址是否填成了网站地址',
  model_blocked: '这个模型已被该 Key 拉黑',
  model_not_allowed: '这个模型不在该 Key 的白名单里',
  total_token_limit_exceeded: '这条 Key 已用完总 token 额度',
  total_cost_limit_exceeded: '这条 Key 已用完总金额额度'
};

export default {
  title: '游乐场',
  css: 'playground',

  mount(root, ctx) {
    const q = (s) => root.querySelector(s);
    const userEl = q('#pg-user');
    const slugEl = q('#pg-slug');
    const modelEl = q('#pg-model');
    const modelSelect = q('#pg-model-select');
    const modelHint = q('#pg-model-hint');
    const fetchModelsBtn = q('#pg-fetch-models');
    const systemEl = q('#pg-system');
    const streamEl = q('#pg-stream');
    const targetEl = q('#pg-target');
    const curlEl = q('#pg-curl');
    const stateEl = q('#pg-state');
    const logEl = q('#pg-log');
    const subEl = q('#pg-chat-sub');
    const promptEl = q('#pg-prompt');
    const sendBtn = q('#pg-send');
    const usage = { in: null, out: null, cache: null };

    const state = { busy: false, history: [], target: '', ac: null };

    const me = ctx.me || null;
    if (me && me.username) {
      userEl.value = me.username;
      const hint = q('#pg-user-hint');
      if (hint) hint.textContent = '默认是你自己；测试别人的地址时改成对方用户名。';
    }
    modelEl.value = DEFAULT_MODEL;

    /* ---------------- 从托管链接解析用户名 + slug ---------------- */
    // 认这几种写法（都不要求带 origin）：
    //   https://站点/u/alice/abcd1234
    //   https://站点/u/alice/abcd1234/v1/chat/completions?x=1#y
    //   /u/alice/abcd1234/v1beta/models/gemini-2.0-flash:generateContent
    //   u/alice/abcd1234
    const LINK_RE = /(?:^|\/\/[^/?#]+|^[a-z]+:)?\/?u\/([^/?#\s]+)\/([^/?#\s]+)/i;

    function parseRelayLink(raw) {
      const text = String(raw === undefined || raw === null ? '' : raw).trim();
      if (!text) return null;
      const m = LINK_RE.exec(text);
      if (!m) return null;
      const decode = (s) => {
        try { return decodeURIComponent(s); } catch (e) { return s; }
      };
      const user = decode(m[1]).trim();
      const slug = decode(m[2]).trim();
      if (!user || !slug) return null;
      return { user, slug };
    }

    // 解析并填入；quiet=true 时失败不弹横幅（粘贴/输入时静默尝试）
    function applyLink(raw, quiet) {
      const parsed = parseRelayLink(raw);
      if (!parsed) {
        if (!quiet) U.toast('没认出 /u/用户名/slug 这一段，检查一下链接', true);
        return false;
      }
      const changed = userEl.value.trim() !== parsed.user || slugEl.value.trim() !== parsed.slug;
      userEl.value = parsed.user;
      slugEl.value = parsed.slug;
      refreshTarget();
      if (changed) U.toast('已填入：' + parsed.user + ' / ' + parsed.slug, false, 'ok');
      return true;
    }

    /* ---------------- 目标地址与 curl ---------------- */
    function relayBase() {
      const user = userEl.value.trim();
      const slug = slugEl.value.trim();
      if (!user || !slug) return '';
      return '/u/' + encodeURIComponent(user) + '/' + encodeURIComponent(slug);
    }

    function requestPath() {
      const base = relayBase();
      return base ? base + '/v1/chat/completions' : '';
    }

    function bodySample() {
      const body = { model: modelEl.value.trim() || DEFAULT_MODEL, messages: [] };
      const sys = systemEl.value.trim();
      if (sys) body.messages.push({ role: 'system', content: sys });
      body.messages.push({ role: 'user', content: '你好' });
      if (streamEl.checked) body.stream = true;
      return body;
    }

    function snippet() {
      if (!state.target) return '填写用户名与 slug 后生成';
      return 'curl "' + state.target + '" \\\n' +
        '  -H "content-type: application/json" \\\n' +
        "  -d '" + JSON.stringify(bodySample()) + "'";
    }

    function refreshTarget() {
      const path = requestPath();
      state.target = path ? window.location.origin + path : '';
      targetEl.value = state.target;
      curlEl.textContent = snippet();

      if (path) {
        stateEl.className = 'badge badge--accent';
        stateEl.textContent = '目标就绪';
      } else {
        stateEl.className = 'badge badge--muted';
        stateEl.textContent = '未填写目标';
      }
      if (!state.busy) {
        subEl.textContent = path
          ? (modelEl.value.trim() || DEFAULT_MODEL) + ' · ' + (streamEl.checked ? '流式输出' : '一次性返回')
          : '发一条消息，看看返回结果。';
      }
    }

    /* ---------------- 上游模型列表 ---------------- */
    function setModelHint(text) {
      if (modelHint) modelHint.textContent = text;
    }

    function fillModelSelect(models) {
      if (!modelSelect) return;
      const current = modelEl.value.trim();
      modelSelect.innerHTML = '<option value="">点击选择模型</option>' + models.map((m) => (
        '<option value="' + U.esc(m) + '">' + U.esc(m) + '</option>'
      )).join('');
      modelSelect.value = models.indexOf(current) !== -1 ? current : '';
    }

    // 兼容 OpenAI / Anthropic 的 {data:[{id}]}、Gemini 的 {models:[{name}]} 以及纯字符串数组
    function parseModels(obj) {
      const raw = Array.isArray(obj) ? obj : (obj && (obj.data || obj.models)) || [];
      if (!Array.isArray(raw)) return [];
      const out = [];
      raw.forEach((it) => {
        let id = '';
        if (typeof it === 'string') id = it;
        else if (it && typeof it === 'object') id = it.id || it.model || it.name || '';
        id = String(id).replace(/^models\//, '').trim();
        if (id && id.length <= 200 && out.indexOf(id) === -1) out.push(id);
      });
      return out.sort();
    }

    async function fetchModels() {
      const base = relayBase();
      if (!base) {
        U.toast('先填写用户名与 slug', true);
        return;
      }
      if (fetchModelsBtn) {
        fetchModelsBtn.disabled = true;
        fetchModelsBtn.innerHTML = '<span class="spin"></span>';
      }
      setModelHint('正在从上游读取模型列表…');
      try {
        const res = await fetch(window.location.origin + base + '/v1/models', {
          headers: { accept: 'application/json' }
        });
        const text = await res.text();
        if (!res.ok) {
          const retry = res.headers.get('retry-after');
          setModelHint('读取失败：HTTP ' + res.status + (retry ? '，' + retry + ' 秒后可重试' : '') +
            '。也可以直接手动填写模型名。');
          U.toast('读取模型列表失败（HTTP ' + res.status + '）', true);
          return;
        }
        let obj = null;
        try { obj = JSON.parse(text); } catch (e) { obj = null; }
        const models = parseModels(obj);
        if (!models.length) {
          fillModelSelect([]);
          setModelHint('上游没有返回可识别的模型列表，直接手动填写模型名即可。');
          return;
        }
        fillModelSelect(models);
        if (!modelEl.value.trim()) {
          modelEl.value = models[0];
          if (modelSelect) modelSelect.value = models[0];
        }
        setModelHint('已从上游读取 ' + models.length + ' 个模型，可在上方选择，也可以手动输入。');
        refreshTarget();
      } catch (err) {
        setModelHint('连不上上游：' + ((err && err.message) || String(err)) + '。请检查用户名与 slug。');
        U.toast('连不上上游', true);
      } finally {
        if (fetchModelsBtn) {
          fetchModelsBtn.disabled = false;
          fetchModelsBtn.textContent = '获取列表';
        }
      }
    }

    /* ---------------- 对话气泡 ---------------- */
    function dropHint() {
      const hint = logEl.querySelector('.pg__hint');
      if (hint) hint.remove();
    }

    function scrollLog() {
      logEl.scrollTop = logEl.scrollHeight;
    }

    function makeBubble(kind) {
      dropHint();
      const box = document.createElement('div');
      box.className = 'pg__bubble pg__bubble--' + kind;
      const text = document.createElement('p');
      text.className = 'pg__text';
      box.appendChild(text);
      logEl.appendChild(box);
      scrollLog();
      return { box, text };
    }

    function pushBubble(kind, value) {
      const b = makeBubble(kind);
      b.text.textContent = value;
      return b;
    }

    function typingDots(node) {
      node.innerHTML = '<span class="pg__dots"><i></i><i></i><i></i></span>';
    }

    function showError(title, detail) {
      const b = makeBubble('err');
      b.text.textContent = title;
      if (detail) {
        const raw = document.createElement('pre');
        raw.className = 'pg__raw';
        raw.textContent = detail;
        b.box.appendChild(raw);
      }
      scrollLog();
    }

    function setUsage(u) {
      if (!u) return;
      const hasPrompt = u.prompt_tokens !== undefined;
      const rawIn = hasPrompt ? u.prompt_tokens : u.input_tokens;
      const tout = u.completion_tokens !== undefined ? u.completion_tokens : u.output_tokens;
      const cached = u.cache_read_input_tokens !== undefined
        ? u.cache_read_input_tokens
        : (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) !== undefined
          ? u.prompt_tokens_details.cached_tokens
          : u.cached_tokens;
      // 展示口径：输入含缓存命中。OpenAI 的 prompt_tokens 已包含缓存；
      // Anthropic 的 input_tokens 不含，需要补上。
      let tin = rawIn;
      if (!hasPrompt && rawIn !== undefined && cached !== undefined) {
        tin = (Number(rawIn) || 0) + (Number(cached) || 0);
      }
      if (tin !== undefined) usage.in = tin;
      if (tout !== undefined) usage.out = tout;
      if (cached !== undefined) usage.cache = cached;
      q('#pg-in').textContent = usage.in === null ? '—' : U.fmt.int(usage.in);
      q('#pg-out').textContent = usage.out === null ? '—' : U.fmt.int(usage.out);
      q('#pg-cache').textContent = usage.cache === null ? '—' : U.fmt.int(usage.cache);
    }

    /* ---------------- 发送 ---------------- */
    function messagesFor(text) {
      const list = [];
      const sys = systemEl.value.trim();
      if (sys) list.push({ role: 'system', content: sys });
      state.history.forEach((m) => list.push(m));
      list.push({ role: 'user', content: text });
      return list;
    }

    function statusTitle(status, info, retry) {
      const codeHint = info && info.error && ERR_CODE_HINT[info.error];
      const hint = codeHint || ERR_HINT[status] || '请求失败';
      let title = 'HTTP ' + status + ' · ' + hint;
      if (status === 429 && retry > 0) title += '，' + retry + ' 秒后重试';
      if (status === 502 && info && info.stage) title += '（' + info.stage + '）';
      if (!codeHint && info && info.error && info.error !== 'upstream_error') title += ' · ' + info.error;
      return title;
    }

    async function send() {
      if (state.busy) return;
      const text = promptEl.value.trim();
      const user = userEl.value.trim();
      const slug = slugEl.value.trim();

      if (!user) { U.toast('请填写用户名', true); userEl.focus(); return; }
      if (!slug) { U.toast('请填写这条地址的 slug', true); slugEl.focus(); return; }
      if (!text) { U.toast('消息不能为空', true); promptEl.focus(); return; }

      refreshTarget();
      if (!state.target) { U.toast('请求地址还不完整', true); return; }

      state.busy = true;
      sendBtn.disabled = true;
      sendBtn.innerHTML = '<span class="spin"></span>';
      promptEl.value = '';

      pushBubble('user', text);
      const ai = makeBubble('ai');
      typingDots(ai.text);

      const started = performance.now();
      const abort = new AbortController();
      state.ac = abort;
      const streaming = streamEl.checked;
      let acc = '';
      let failed = false;

      try {
        const res = await fetch(state.target, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: modelEl.value.trim() || DEFAULT_MODEL,
            stream: streaming,
            messages: messagesFor(text)
          }),
          signal: abort.signal
        });

        if (!res.ok) {
          const raw = await res.text().catch(() => '');
          let info = null;
          try { info = JSON.parse(raw); } catch (e) { info = null; }
          const headerRetry = Number(res.headers.get('retry-after'));
          const retry = Number.isFinite(headerRetry) && headerRetry > 0
            ? headerRetry
            : (info && Number(info.retryAfter)) || 0;
          failed = true;
          ai.box.parentNode.removeChild(ai.box);
          showError(statusTitle(res.status, info, retry), raw.slice(0, 700));
          return;
        }

        const ctype = String(res.headers.get('content-type') || '');
        if (streaming && res.body && typeof res.body.getReader === 'function' && ctype.indexOf('text/event-stream') !== -1) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buffer = '';
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            buffer += decoder.decode(part.value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
              const clean = line.replace(/\r$/, '');
              if (clean.indexOf('data:') !== 0) continue;
              const payload = clean.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              let obj = null;
              try { obj = JSON.parse(payload); } catch (e) { continue; }
              const delta = obj && obj.choices && obj.choices[0] && obj.choices[0].delta;
              const chunk = delta && typeof delta.content === 'string' ? delta.content : '';
              if (chunk) {
                acc += chunk;
                ai.text.textContent = acc;
                scrollLog();
              }
              if (obj && obj.usage) setUsage(obj.usage);
            }
          }
        } else {
          const obj = await res.json();
          const choice = obj && obj.choices && obj.choices[0];
          acc = choice && choice.message && typeof choice.message.content === 'string'
            ? choice.message.content
            : (typeof obj.content === 'string' ? obj.content : '');
          if (obj && obj.usage) setUsage(obj.usage);
        }

        if (!acc) {
          ai.box.parentNode.removeChild(ai.box);
          showError('响应是空的', '上游返回了成功状态，但没有可以显示的内容。');
          return;
        }
        ai.text.textContent = acc;
        scrollLog();

        state.history.push({ role: 'user', content: text });
        state.history.push({ role: 'assistant', content: acc });
        if (state.history.length > HISTORY_MAX) state.history = state.history.slice(-HISTORY_MAX);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        failed = true;
        if (ai.box.parentNode) ai.box.parentNode.removeChild(ai.box);
        showError('网络错误', (err && err.message) || String(err));
      } finally {
        if (state.ac === abort) state.ac = null;
        state.busy = false;
        sendBtn.disabled = false;
        sendBtn.textContent = '发送';
        q('#pg-latency').textContent = Math.round(performance.now() - started) + ' ms';
        if (!failed && !acc) q('#pg-latency').textContent = '— ms';
        refreshTarget();
      }
    }

    /* ---------------- 清空 / 复制 ---------------- */
    function resetChat() {
      if (state.busy && state.ac) state.ac.abort();
      state.history = [];
      usage.in = null;
      usage.out = null;
      usage.cache = null;
      q('#pg-in').textContent = '—';
      q('#pg-out').textContent = '—';
      q('#pg-cache').textContent = '—';
      q('#pg-latency').textContent = '— ms';
      logEl.innerHTML = '<p class="pg__hint">已清空。填好目标和消息，再发一条试试。</p>';
    }

    /* ---------------- 事件 ---------------- */
    [userEl, slugEl, modelEl, systemEl, streamEl].forEach((node) => {
      node.addEventListener('input', refreshTarget);
      node.addEventListener('change', refreshTarget);
    });

    // 托管链接：粘贴即可自动填好用户名与 slug；输入过程中静默尝试，认不出来不打扰
    const linkEl = q('#pg-link');
    const linkBtn = q('#pg-link-parse');
    if (linkEl) {
      linkEl.addEventListener('input', () => { applyLink(linkEl.value, true); });
      linkEl.addEventListener('paste', () => {
        // 粘贴的内容要等浏览器写进 input 之后才读得到
        window.setTimeout(() => { applyLink(linkEl.value, false); }, 0);
      });
      linkEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          if (applyLink(linkEl.value, false)) linkEl.blur();
        }
      });
    }
    if (linkBtn) {
      linkBtn.addEventListener('click', () => applyLink(linkEl ? linkEl.value : '', false));
    }

    if (modelSelect) {
      modelSelect.addEventListener('change', () => {
        const value = modelSelect.value;
        if (value) {
          modelEl.value = value;
          refreshTarget();
        } else {
          modelEl.focus();
        }
      });
    }

    modelEl.addEventListener('input', () => {
      if (modelSelect && modelSelect.value !== modelEl.value.trim()) modelSelect.value = '';
    });

    if (fetchModelsBtn) fetchModelsBtn.addEventListener('click', fetchModels);

    sendBtn.addEventListener('click', send);

    promptEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        send();
      }
    });

    q('#pg-clear').addEventListener('click', resetChat);

    q('#pg-copy-curl').addEventListener('click', () => {
      if (!state.target) { U.toast('先填写用户名与 slug', true); return; }
      U.copy(snippet(), 'curl 片段已复制');
    });

    refreshTarget();

    return function cleanup() {
      if (state.ac) {
        try { state.ac.abort(); } catch (e) { /* 忽略 */ }
        state.ac = null;
      }
    };
  }
};