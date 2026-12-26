"""What a site page is read with: scripts, selectors, words and limits."""

from __future__ import annotations

import json

_MASK_SELECTORS = (
    'input[type="password" i]',
    'input[autocomplete~="one-time-code"]',
    'input[autocomplete^="cc-"]',
)
_CAPTCHA_FRAMES = ("recaptcha", "hcaptcha", "challenges.cloudflare.com")
_CAPTCHA_TEXT = ("보안문자", "자동입력 방지", "i'm not a robot")
_EXTRA_AUTH_TEXT = ("2단계 인증", "추가 인증", "본인 확인")
_TYPE_REFUSED = frozenset({"file", "checkbox", "radio", "hidden", "submit", "image"})
_CHECKED_LABEL = "선택함"
_UNCHECKED_LABEL = "선택 " + "안 함"
_ELEMENT_SELECTOR = "a, button, input, textarea, select, [role=button]"
_MAX_ELEMENTS = 60
_MAX_LABEL = 80
_MAX_TEXT = 4000
_SENSITIVE_LABELS = (
    "주민등록",
    "주민번호",
    "계좌",
    "카드번호",
    "비밀번호",
    "인증번호",
    "password",
    "one-time-code",
    "account number",
    "routing number",
    "cvv",
    "cvc",
)
_ELEMENT_TAG = "el => el.tagName.toLowerCase()"
_FIELD_INFO = """el => ({
  tag: el.tagName.toLowerCase(),
  type: (el.getAttribute('type') || '').toLowerCase(),
  label: el.getAttribute('aria-label') || el.getAttribute('placeholder')
    || el.getAttribute('name') || '',
  inForm: !!el.form,
})"""
_MASK_LABELS = r"""() => {
  const words = __WORDS__;
  let count = 0;
  for (const el of document.querySelectorAll('input, textarea')) {
    const label = ((el.getAttribute('aria-label') || '') + ' '
      + (el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('name') || '')
      + ' ' + (el.id || '')).toLowerCase();
    if (words.some(word => label.includes(word))) {
      el.setAttribute('data-push-mask', '1');
      count += 1;
    }
  }
  return count;
}""".replace("__WORDS__", json.dumps(_SENSITIVE_LABELS))
# Form values for the approval hash. Secret values stay in the page: only presence and length
# come back, so a changed password is caught without reading it.
_FORM_STATE = r"""() => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const labelOf = el => {
    const tag = el.tagName.toLowerCase();
    const named = pick(el.getAttribute('aria-label')) || pick(el.getAttribute('placeholder'))
      || pick(el.getAttribute('name'));
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return named;
    return pick(el.getAttribute('aria-label')) || pick(el.innerText)
      || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
  };
  const words = __WORDS__;
  const isSecret = (el, label) => {
    const type = (el.getAttribute('type') || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (type === 'password' || ac.includes('one-time-code') || ac.startsWith('cc-')) return true;
    const low = (label + ' ' + (el.getAttribute('name') || '') + ' ' + (el.id || '')).toLowerCase();
    return words.some(word => low.includes(word));
  };
  const fields = [];
  for (const el of document.querySelectorAll('input, textarea, select')) {
    if (fields.length >= 40) break;
    if (el.disabled) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'file', 'reset'].includes(type)) continue;
    const label = labelOf(el).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!label) continue;
    const secret = isSecret(el, label);
    let value = '';
    if (tag === 'select') value = el.options[el.selectedIndex]
      ? el.options[el.selectedIndex].label : '';
    else if (type === 'checkbox' || type === 'radio') value = el.checked ? 'checked' : 'unchecked';
    else value = el.value || '';
    const kind = secret ? 'secret' : tag === 'select' ? 'select'
      : (type === 'checkbox' || type === 'radio') ? 'check' : 'text';
    const entry = { label, kind,
      value: secret ? (value ? '••••' : '') : String(value).slice(0, 500) };
    if (secret) { entry.present = !!value; entry.length = String(value).length; }
    fields.push(entry);
  }
  return { url: location.href, fields };
}""".replace("__WORDS__", json.dumps(_SENSITIVE_LABELS))
_ELEMENT_LABEL = """el => {
  const pick = value => typeof value === 'string' && value.trim() ? value : '';
  const tag = el.tagName.toLowerCase();
  const named = pick(el.getAttribute('aria-label')) || pick(el.getAttribute('placeholder'))
    || pick(el.getAttribute('name'));
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return named;
  return pick(el.getAttribute('aria-label')) || pick(el.innerText)
    || pick(el.getAttribute('placeholder')) || pick(el.getAttribute('name'));
}"""
_IFRAME_SRCS = """() => Array.from(document.querySelectorAll('iframe'))
  .map(frame => frame.getAttribute('src') || '')"""
_PAGE_TEXT = """() => {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;width:1000px;';
  const clone = document.body.cloneNode(true);
  clone.querySelectorAll('input, textarea, select, script, style, noscript, template')
    .forEach(el => el.remove());
  host.appendChild(clone);
  document.documentElement.appendChild(host);
  const text = host.innerText || '';
  host.remove();
  return text;
}"""
