/* Small UI helpers: toasts, busy overlay, modal dialogs. */
(function () {
  'use strict';

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'html') el.innerHTML = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function icon(name, cls) {
    const span = document.createElement('span');
    span.innerHTML = `<svg class="ic ${cls || ''}"><use href="#i-${name}"/></svg>`;
    return span.firstChild;
  }

  function toast(msg, type, ms) {
    const el = h('div', { class: 'toast ' + (type || '') }, msg);
    document.getElementById('toasts').append(el);
    setTimeout(() => { el.style.transition = 'opacity .25s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 260); }, ms || (type === 'error' ? 5200 : 2600));
  }

  let busyCount = 0;
  function busy(on, text) {
    busyCount = Math.max(0, busyCount + (on ? 1 : -1));
    document.getElementById('busy').hidden = busyCount === 0;
    if (on && text) document.getElementById('busyText').textContent = text;
  }

  /** Opens a modal. Returns {close, el}. `onClose(result)` fires once. */
  function modal({ title, body, buttons = [], size, onClose, dismissable = true }) {
    let done = false;
    const back = h('div', { class: 'modal-back' });
    const close = (result) => {
      if (done) return; done = true;
      back.remove();
      document.removeEventListener('keydown', onKey, true);
      onClose && onClose(result);
    };
    const foot = h('div', { class: 'modal-foot' },
      buttons.map(b => b === 'spacer' ? h('span', { class: 'spacer' }) :
        h('button', { class: 'btn ' + (b.primary ? 'primary' : '') + (b.danger ? ' danger' : ''), onclick: () => b.onClick ? b.onClick(close) : close(b.value) }, b.label)));
    const box = h('div', { class: 'modal ' + (size || ''), role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-head' }, h('h2', null, title),
        dismissable ? h('button', { class: 'icon-btn sm', title: 'סגור', onclick: () => close(null) }, icon('close')) : null),
      h('div', { class: 'modal-body' }, body),
      buttons.length ? foot : null);
    back.append(box);
    if (dismissable) back.addEventListener('pointerdown', e => { if (e.target === back) close(null); });
    function onKey(e) {
      if (e.key === 'Escape' && dismissable) { e.stopPropagation(); e.preventDefault(); close(null); }
    }
    document.addEventListener('keydown', onKey, true);
    document.body.append(back);
    return { close, el: box };
  }

  function confirmDialog(title, text, okLabel, danger) {
    return new Promise(res => {
      modal({
        title, size: 'sm', body: h('p', null, text), onClose: v => res(!!v),
        buttons: [{ label: okLabel || 'אישור', primary: !danger, danger, value: true }, { label: 'ביטול', value: false }],
      });
    });
  }

  function promptDialog(title, text, { type = 'text', okLabel = 'אישור', value = '' } = {}) {
    return new Promise(res => {
      const input = h('input', { class: 'field', type, value, dir: 'auto' });
      const m = modal({
        title, size: 'sm', onClose: v => res(v),
        body: h('div', null, text ? h('p', null, text) : null, input),
        buttons: [{ label: okLabel, primary: true, onClick: c => c(input.value) }, { label: 'ביטול', value: null }],
      });
      input.addEventListener('keydown', e => { if (e.key === 'Enter') m.close(input.value); });
      setTimeout(() => input.focus(), 30);
    });
  }

  window.PE = window.PE || {};
  window.PE.ui = { h, icon, toast, busy, modal, confirm: confirmDialog, prompt: promptDialog };
})();
