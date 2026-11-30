/* 人机验证自动接线：兼容现有四个表单的 captcha 结构，自动完成 PoW 并补齐环境指纹。 */
import { captchaEnv, solvePow } from './pow.js';

const env = captchaEnv();
window.__veilCaptchaEnv = env;

const A = window.VeilAPI;
if (A && typeof A.apiPost === 'function' && !A.__powWrapped) {
  const origPost = A.apiPost;
  A.apiPost = function (path, body, opts) {
    let next = body;
    if (body && typeof body === 'object' && body.captchaId && !body.captchaEnv) {
      next = Object.assign({}, body, { captchaEnv: env });
    }
    return origPost.call(A, path, next, opts);
  };
  A.__powWrapped = true;
}

const challenges = new Map();
const origFetch = window.fetch.bind(window);
window.fetch = function (input, init) {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  return origFetch(input, init).then((res) => {
    if (url.indexOf('/api/auth/captcha') !== -1) {
      res.clone().json().then((data) => {
        if (data && data.challenge) {
          challenges.set(String(data.challenge), data);
          scan();
        }
      }).catch(() => {});
    }
    return res;
  });
};

const PAIRS = [
  ['#captcha-q', '#captcha-a'],
  ['#login-captcha-q', '#login-captcha-a'],
  ['#login-pw-captcha-q', '#login-pw-captcha-a'],
  ['#reset-captcha-q', '#reset-captcha-a'],
];

function wire(q, a) {
  const text = q.textContent.trim();
  if (!/^[0-9a-f]{16,128}$/i.test(text) || a.value) return;
  const cap = challenges.get(text);
  if (!cap) return;
  // 隐藏「答案」输入：用户不需要手填
  const field = a.closest('.field');
  if (field) field.hidden = true;
  q.textContent = '验证中…';
  q.classList.add('is-busy');
  solvePow(text, cap.difficulty).then((nonce) => {
    a.value = nonce;
    q.textContent = '✓ 已验证';
    q.classList.remove('is-busy');
    // 已消费的挑战不再需要保留（避免 Map 随验证码发送无限增长）
    challenges.delete(text);
  }).catch(() => {
    q.textContent = '验证失败，点「重新验证」';
    q.classList.remove('is-busy');
  });
}

function scan() {
  // 绝大多数页面没有验证码：没有任何挑战时直接返回，避免每次 DOM 变动都做 6 次全文档查询。
  if (challenges.size === 0) return;
  for (const [qs, as] of PAIRS) {
    const q = document.querySelector(qs);
    const a = document.querySelector(as);
    if (q && a) wire(q, a);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', scan, { once: true });
} else {
  scan();
}
new MutationObserver(scan).observe(document.documentElement, {
  subtree: true,
  childList: true,
  characterData: true,
});