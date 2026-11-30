/* VeilRelay · 实时事件（SSE）
 *
 * 为什么不是轮询：数据只在「真的有变化」时由服务端推一条事件，页面收到后再按需拉一次最新数据。
 * EventSource 不能带 Authorization 头，所以先用正常接口取一张一次性 ticket（60 秒、用一次失效），
 * 再用 /api/events?ticket=… 建流——长期令牌不会出现在 URL 里。
 *
 * 用法：
 *   const off = VeilEvents.on('keys', () => reload());   // 返回退订函数
 *   VeilEvents.open();                                    // 登录后开
 *   VeilEvents.stop();                                    // 退出登录时关
 */
window.VeilEvents = (function () {
  const handlers = new Map(); // type -> Set<fn>
  let es = null;
  let retryTimer = 0;
  let retryDelay = 1000;
  let stopped = false;
  let connecting = false;

  // EventSource 不能带请求头：限流按设备分桶，所以指纹走查询参数（服务端只存摘要）
  function fpParam(prefix) {
    const A = window.VeilAPI;
    const fp = A && typeof A.deviceFingerprint === 'function' ? A.deviceFingerprint() : '';
    if (!fp) return '';
    return (prefix || '?') + 'fp=' + encodeURIComponent(fp);
  }

  function emit(type, data) {
    const set = handlers.get(type);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(data);
      } catch (e) {
        /* 单个订阅者报错不影响其它订阅者 */
      }
    }
  }

  function on(type, fn) {
    if (typeof fn !== 'function') return () => {};
    if (!handlers.has(type)) handlers.set(type, new Set());
    handlers.get(type).add(fn);
    return function off() {
      const set = handlers.get(type);
      if (set) set.delete(fn);
    };
  }

  function closeStream() {
    if (!es) return;
    try {
      es.close();
    } catch (e) {
      /* ignore */
    }
    es = null;
  }

  /* ---- 公开流：首页平台统计 / 公开 Key 目录 ----
     匿名访客没有登录态，走单独的一条 /api/public/events（只推「有变化」，不带用户数据）。
     服务端还没上线这条流（或连接失败）时自动退化为「页面可见时每 15 秒拉一次」，
     两种情况页面都能自己刷新，不需要谁去点刷新按钮。 */
  let publicClose = null;

  function openPublic(handler) {
    if (typeof handler !== 'function') return () => {};
    if (publicClose) return publicClose;

    let closed = false;
    let stream = null;
    let failures = 0;
    let retryTimer = 0;
    let pollTimer = 0;

    const notify = () => {
      if (closed) return;
      try {
        handler({ at: Date.now() });
      } catch (e) {
        /* ignore */
      }
    };

    const startPoll = () => {
      if (closed || pollTimer) return;
      pollTimer = window.setInterval(() => {
        if (document.hidden) return;
        notify();
      }, 15000);
    };

    const stopPoll = () => {
      if (!pollTimer) return;
      window.clearInterval(pollTimer);
      pollTimer = 0;
    };

    function connect() {
      if (closed || stream || pollTimer) return;
      try {
        stream = new EventSource('/api/public/events' + fpParam('?'));
      } catch (e) {
        stream = null;
        startPoll();
        return;
      }
      stream.addEventListener('public', notify);
      stream.addEventListener('error', () => {
        try {
          stream.close();
        } catch (e) {
          /* ignore */
        }
        stream = null;
        failures += 1;
        // 端点不存在（服务端未更新）或连不上：直接退化为轮询，不再反复重连
        if (failures >= 2) {
          startPoll();
          return;
        }
        window.clearTimeout(retryTimer);
        retryTimer = window.setTimeout(connect, 2000);
      });
    }

    const onVisible = () => {
      if (document.hidden || closed) return;
      if (stream) return;
      if (pollTimer) {
        notify();
        return;
      }
      connect();
    };

    document.addEventListener('visibilitychange', onVisible);
    connect();

    const close = () => {
      closed = true;
      stopPoll();
      window.clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', onVisible);
      if (stream) {
        try {
          stream.close();
        } catch (e) {
          /* ignore */
        }
        stream = null;
      }
      publicClose = null;
    };
    publicClose = close;
    return close;
  }

  function scheduleRetry() {
    if (stopped) return;
    window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(connect, retryDelay);
    retryDelay = Math.min(30000, Math.max(1000, retryDelay * 2));
  }

  async function connect() {
    if (stopped || es || connecting) return;
    const A = window.VeilAPI;
    if (!A || (A.getToken && !A.getToken())) return;
    connecting = true;
    let ticket = '';
    try {
      const res = await A.apiPost('/api/events/ticket', {});
      ticket = res && res.ticket ? String(res.ticket) : '';
    } catch (e) {
      ticket = '';
    } finally {
      connecting = false;
    }
    if (stopped) return;
    if (!ticket) {
      scheduleRetry();
      return;
    }
    try {
      es = new EventSource('/api/events?ticket=' + encodeURIComponent(ticket) + fpParam('&'));
    } catch (e) {
      es = null;
      scheduleRetry();
      return;
    }
    es.addEventListener('open', () => {
      retryDelay = 1000;
    });
    for (const type of ['hello', 'keys', 'stats', 'account', 'admin']) {
      es.addEventListener(type, (ev) => {
        let data = {};
        try {
          data = JSON.parse((ev && ev.data) || '{}');
        } catch (e) {
          data = {};
        }
        emit(type, data);
      });
    }
    es.addEventListener('error', () => {
      // ticket 是一次性的：不要依赖 EventSource 自带重连，关掉后重新取票
      closeStream();
      scheduleRetry();
    });
  }

  function open() {
    stopped = false;
    retryDelay = 1000;
    window.clearTimeout(retryTimer);
    connect();
  }

  function stop() {
    stopped = true;
    window.clearTimeout(retryTimer);
    closeStream();
  }

  return {
    on,
    open,
    openPublic,
    stop,
    get connected() {
      return !!es;
    },
  };
})();