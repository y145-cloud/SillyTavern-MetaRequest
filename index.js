/**
 * 元指令注入 (Meta Request) for SillyTavern
 *
 * 在聊天输入框里写 <request:内容>，发送时把这段内容截下来，不发给 AI，
 * 之后每一轮生成都通过 extension prompt 自动注入到上下文里。
 */

import { extension_settings, getContext } from '../../../extensions.js';
import {
    chat,
    chat_metadata,
    eventSource,
    event_types,
    extension_prompt_roles,
    extension_prompt_types,
    saveSettingsDebounced,
    setExtensionPrompt,
} from '../../../../script.js';
import { IGNORE_SYMBOL } from '../../../constants.js';
import { escapeHtml } from '../../../utils.js';

const MODULE_NAME = 'meta-request';
const PROMPT_KEY = 'meta-request-injection';
const CHAT_META_KEY = 'meta-request';

const DEFAULT_SETTINGS = {
    enabled: true,
    header: '【元指令｜必须遵守】',
    position: 1, // extension_prompt_types.IN_CHAT
    depth: 0,
    role: 0, // extension_prompt_roles.SYSTEM
    defaultScope: 'chat', // 'chat' | 'global'
    showBadge: true,
    globalRequests: [],
};

// <request:内容> / <request：内容>，内容不能包含 ">"
const REQUEST_TAG_RE = /<\s*request\s*[:：]\s*([\s\S]*?)>/gi;
const REQUEST_TAG_TEST = /<\s*request\s*[:：]/i;

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

function settings() {
    if (!extension_settings[MODULE_NAME] || typeof extension_settings[MODULE_NAME] !== 'object') {
        extension_settings[MODULE_NAME] = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    }
    const s = extension_settings[MODULE_NAME];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[key] === undefined) {
            s[key] = Array.isArray(value) ? [] : value;
        }
    }
    if (!Array.isArray(s.globalRequests)) {
        s.globalRequests = [];
    }
    return s;
}

function uid() {
    return 'mr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function hasChat() {
    try {
        const ctx = getContext();
        return Boolean(ctx.getCurrentChatId?.() || ctx.chatId);
    } catch {
        return false;
    }
}

function chatRequests(create = true) {
    if (!chat_metadata || typeof chat_metadata !== 'object') {
        return [];
    }
    const bucket = chat_metadata[CHAT_META_KEY];
    if (bucket && Array.isArray(bucket.requests)) {
        return bucket.requests;
    }
    if (!create) {
        return [];
    }
    chat_metadata[CHAT_META_KEY] = { requests: [] };
    return chat_metadata[CHAT_META_KEY].requests;
}

function activeRequests() {
    return [...chatRequests(false), ...settings().globalRequests].filter(r => r && r.enabled !== false && r.text);
}

function toast(message, type = 'success') {
    try {
        const t = window.toastr ?? globalThis.toastr;
        if (t && typeof t[type] === 'function') {
            t[type](message);
            return;
        }
    } catch {
        /* ignore */
    }
    console.log('[元指令]', message);
}

async function saveChatSafe() {
    try {
        const ctx = getContext();
        await ctx.saveChat?.();
    } catch (error) {
        console.warn('[元指令] 保存聊天失败', error);
    }
}

/* ------------------------------------------------------------------ */
/* 注入                                                                */
/* ------------------------------------------------------------------ */

function buildInjection() {
    const s = settings();
    const items = activeRequests();
    if (!s.enabled || items.length === 0) {
        return '';
    }
    const body = items
        .map((item, index) => `${index + 1}. ${String(item.text).replace(/\s+/g, ' ').trim()}`)
        .join('\n');
    return `${String(s.header || '').trim()}\n${body}`.trim();
}

function syncInjection() {
    const s = settings();
    const value = buildInjection();
    if (!value) {
        setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.IN_PROMPT, 0);
        return;
    }
    const position = Number(s.position);
    const depth = position === extension_prompt_types.IN_CHAT ? Math.max(0, Number(s.depth) || 0) : 0;
    const role = Number(s.role) || extension_prompt_roles.SYSTEM;
    setExtensionPrompt(PROMPT_KEY, value, position, depth, false, role);
}

/* ------------------------------------------------------------------ */
/* 增删改                                                              */
/* ------------------------------------------------------------------ */

function addRequest(text, scope = 'chat') {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) {
        return null;
    }
    const target = scope === 'global' || !hasChat() ? 'global' : 'chat';
    const bucket = target === 'global' ? settings().globalRequests : chatRequests();
    if (bucket.some(item => item.text === clean)) {
        return { duplicate: true, scope: target };
    }
    const item = { id: uid(), text: clean, enabled: true, created: Date.now() };
    bucket.push(item);
    if (target === 'global') {
        saveSettingsDebounced();
    } else {
        saveChatSafe();
    }
    return item;
}

function findRequest(scope, id) {
    const bucket = scope === 'global' ? settings().globalRequests : chatRequests(false);
    const index = bucket.findIndex(item => item.id === id);
    return { bucket, index };
}

function removeRequest(scope, id) {
    const { bucket, index } = findRequest(scope, id);
    if (index < 0) {
        return;
    }
    bucket.splice(index, 1);
    if (scope === 'global') {
        saveSettingsDebounced();
    } else {
        saveChatSafe();
    }
    syncInjection();
    refreshUI();
}

function setRequestEnabled(scope, id, enabled) {
    const { bucket, index } = findRequest(scope, id);
    if (index < 0) {
        return;
    }
    bucket[index].enabled = Boolean(enabled);
    if (scope === 'global') {
        saveSettingsDebounced();
    } else {
        saveChatSafe();
    }
    syncInjection();
    refreshUI();
}

function moveRequest(scope, id) {
    const { bucket, index } = findRequest(scope, id);
    if (index < 0) {
        return;
    }
    const [item] = bucket.splice(index, 1);
    const destination = scope === 'chat' ? settings().globalRequests : chatRequests();
    if (destination.some(other => other.text === item.text)) {
        bucket.splice(index, 0, item);
        toast('另一侧已有同样的元指令', 'warning');
        return;
    }
    destination.push(item);
    saveSettingsDebounced();
    saveChatSafe();
    syncInjection();
    refreshUI();
    toast(scope === 'chat' ? '已提升为全局' : '已改为只在本聊天生效');
}

/* ------------------------------------------------------------------ */
/* 捕获 <request:...>                                                  */
/* ------------------------------------------------------------------ */

function extractRequests(raw) {
    const items = [];
    const text = String(raw ?? '')
        .replace(REQUEST_TAG_RE, (_match, body) => {
            const content = String(body ?? '').trim();
            if (content) {
                items.push(content);
            }
            return '';
        })
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
    return { text, items };
}

async function onMessageSent(messageId) {
    try {
        const message = chat?.[messageId];
        if (!message || !message.is_user || message.is_system) {
            return;
        }
        const raw = String(message.mes ?? '');
        if (!REQUEST_TAG_TEST.test(raw)) {
            return;
        }
        const { text, items } = extractRequests(raw);
        if (items.length === 0) {
            return;
        }

        const defaultScope = settings().defaultScope === 'global' ? 'global' : 'chat';
        const captured = [];
        for (const item of items) {
            const added = addRequest(item, defaultScope);
            if (added && !added.duplicate) {
                captured.push(item);
            }
        }

        message.extra = message.extra ?? {};
        if (captured.length > 0) {
            message.extra.metaRequest = [...(message.extra.metaRequest ?? []), ...captured];
        }

        if (text) {
            message.mes = text;
        } else {
            // 整条消息只有元指令：留在聊天里当记录，但不参与上下文
            message.extra.metaRequestOnly = true;
            message.extra[IGNORE_SYMBOL] = true;
        }

        await saveChatSafe();
        syncInjection();
        refreshUI();

        if (captured.length === 0) {
            toast('元指令已存在，没有重复添加');
        } else if (captured.length === 1) {
            toast(`已记录元指令：${captured[0]}`);
        } else {
            toast(`已记录 ${captured.length} 条元指令`);
        }
    } catch (error) {
        console.error('[元指令] 捕获失败', error);
    }
}

/**
 * IGNORE_SYMBOL 是 Symbol，不会写进聊天存档；重新载入聊天后要补回来。
 */
function hydrateIgnored() {
    for (const message of chat ?? []) {
        if (message?.extra?.metaRequestOnly) {
            message.extra[IGNORE_SYMBOL] = true;
        }
    }
}

/* ------------------------------------------------------------------ */
/* 界面                                                                */
/* ------------------------------------------------------------------ */

function panelHtml() {
    const s = settings();
    return `
<div class="mr-panel">
    <div class="mr-head">
        <span class="mr-fold-hit" data-mr-action="fold" title="点击收起 / 展开">
            <i class="fa-solid fa-chevron-down mr-fold"></i>
            <span class="mr-title"><i class="fa-solid fa-bullseye"></i> 元指令</span>
            <span class="mr-head-count"></span>
        </span>
        <span class="mr-spacer"></span>
        <label class="mr-switch" title="关掉后不再注入，已记录的条目会保留">
            <input type="checkbox" data-mr-setting="enabled" ${s.enabled ? 'checked' : ''}>
            <span>注入</span>
        </label>
        <i class="fa-solid fa-xmark mr-close" data-mr-action="close" title="关闭"></i>
    </div>
    <div class="mr-hint">
        在输入框里写 <code>&lt;request:内容&gt;</code>，发送时这段会被截下来（不发给 AI），之后每轮自动注入。<br>
        句子里同时有正常文字时会照常发送。
    </div>
    <div class="mr-section">
        <div class="mr-section-head"><span>本聊天</span><span class="mr-count" data-scope="chat">0</span></div>
        <div class="mr-list" data-scope="chat"></div>
    </div>
    <div class="mr-section">
        <div class="mr-section-head"><span>全局（所有聊天）</span><span class="mr-count" data-scope="global">0</span></div>
        <div class="mr-list" data-scope="global"></div>
    </div>
    <div class="mr-add">
        <textarea class="text_pole mr-input" rows="2" placeholder="手动写一条元指令，例如：每次回复不超过 100 字"></textarea>
        <div class="mr-add-row">
            <select class="text_pole mr-add-scope">
                <option value="chat">加到本聊天</option>
                <option value="global">加到全局</option>
            </select>
            <div class="menu_button mr-add-btn" data-mr-action="add">添加</div>
        </div>
    </div>
    <details class="mr-adv">
        <summary>注入设置</summary>
        <div class="mr-adv-grid">
            <label>位置
                <select class="text_pole" data-mr-setting="position">
                    <option value="1" ${Number(s.position) === 1 ? 'selected' : ''}>聊天内（按深度）</option>
                    <option value="0" ${Number(s.position) === 0 ? 'selected' : ''}>故事字符串之后</option>
                    <option value="2" ${Number(s.position) === 2 ? 'selected' : ''}>最前面</option>
                </select>
            </label>
            <label>深度
                <input type="number" min="0" max="10000" step="1" class="text_pole" data-mr-setting="depth" value="${Number(s.depth) || 0}">
            </label>
            <label>角色
                <select class="text_pole" data-mr-setting="role">
                    <option value="0" ${Number(s.role) === 0 ? 'selected' : ''}>system</option>
                    <option value="1" ${Number(s.role) === 1 ? 'selected' : ''}>user</option>
                    <option value="2" ${Number(s.role) === 2 ? 'selected' : ''}>assistant</option>
                </select>
            </label>
            <label class="mr-wide">标题
                <input type="text" class="text_pole" data-mr-setting="header" value="${escapeHtml(s.header)}">
            </label>
            <label class="mr-wide mr-check-line">
                <input type="checkbox" data-mr-setting="defaultGlobal" ${s.defaultScope === 'global' ? 'checked' : ''}>
                <span>新捕获的元指令默认加到全局</span>
            </label>
        </div>
    </details>
</div>`;
}

function itemHtml(item, scope) {
    const other = scope === 'chat' ? '全局' : '本聊天';
    const disabled = item.enabled === false;
    return `
<div class="mr-item ${disabled ? 'mr-off' : ''}" data-scope="${scope}" data-id="${item.id}">
    <input type="checkbox" class="mr-check" data-mr-action="toggle" ${disabled ? '' : 'checked'} title="启用 / 停用">
    <div class="mr-text" title="${escapeHtml(item.text)}">${escapeHtml(item.text)}</div>
    <button class="mr-mini" data-mr-action="move" title="移到${other}">${scope === 'chat' ? '升为全局' : '改本聊天'}</button>
    <i class="fa-solid fa-trash-can mr-icon-btn" data-mr-action="delete" title="删除"></i>
</div>`;
}

function renderList(scope) {
    const list = scope === 'global' ? settings().globalRequests : chatRequests(false);
    const $lists = $(`.mr-list[data-scope="${scope}"]`);
    if (list.length === 0) {
        $lists.html(`<div class="mr-empty">${scope === 'chat' ? '这个聊天还没有元指令。' : '还没有全局元指令。'}</div>`);
    } else {
        $lists.html(list.map(item => itemHtml(item, scope)).join(''));
    }
    const active = list.filter(item => item && item.enabled !== false).length;
    $(`.mr-count[data-scope="${scope}"]`).text(active === list.length ? String(active) : `${active}/${list.length}`);
}

function refreshUI() {
    renderList('chat');
    renderList('global');
    updateBadge();
}

function updateBadge() {
    const count = activeRequests().length;
    $('.mr-head-count').text(count > 0 ? `${count} 条生效` : '');
    const $badge = $('#mr_badge');
    if (!$badge.length) {
        return;
    }
    $badge.find('.mr-badge-count').text(String(count));
    $badge.toggleClass('mr-on', count > 0 && settings().enabled);
    $badge.attr('title', settings().enabled ? `元指令：${count} 条生效中（点击管理，按住可拖动）` : '元指令已关闭注入（点击管理，按住可拖动）');
}

const COLLAPSE_STORAGE_KEY = 'meta-request:panel-collapsed';

function readCollapsed() {
    try {
        return localStorage.getItem(COLLAPSE_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
}

function writeCollapsed(value) {
    try {
        localStorage.setItem(COLLAPSE_STORAGE_KEY, value ? '1' : '0');
    } catch {
        /* 隐私模式里存不了，忽略即可 */
    }
}

function applyCollapsed($panel, value) {
    $panel.toggleClass('mr-collapsed', Boolean(value));
}

/* ------------------------------------------------------------------ */
/* 悬浮窗拖动                                                          */
/* ------------------------------------------------------------------ */

const QUICK_POS_STORAGE_KEY = 'meta-request:quick-pos';
const QUICK_MARGIN = 6;

function readQuickPos() {
    try {
        const raw = localStorage.getItem(QUICK_POS_STORAGE_KEY);
        if (!raw) {
            return null;
        }
        const parsed = JSON.parse(raw);
        const left = Number(parsed?.left);
        const top = Number(parsed?.top);
        if (!Number.isFinite(left) || !Number.isFinite(top)) {
            return null;
        }
        return { left, top };
    } catch {
        return null;
    }
}

function writeQuickPos(pos) {
    try {
        if (!pos) {
            localStorage.removeItem(QUICK_POS_STORAGE_KEY);
            return;
        }
        localStorage.setItem(QUICK_POS_STORAGE_KEY, JSON.stringify({
            left: Math.round(Number(pos.left) || 0),
            top: Math.round(Number(pos.top) || 0),
        }));
    } catch {
        /* 隐私模式里存不了，位置只在本次会话有效 */
    }
}

function placeQuick(el, left, top) {
    const rect = el.getBoundingClientRect();
    const width = rect.width || 0;
    const height = rect.height || 0;
    const maxLeft = Math.max(QUICK_MARGIN, window.innerWidth - width - QUICK_MARGIN);
    const maxTop = Math.max(QUICK_MARGIN, window.innerHeight - height - QUICK_MARGIN);
    const nextLeft = Math.min(Math.max(Number(left) || 0, QUICK_MARGIN), maxLeft);
    const nextTop = Math.min(Math.max(Number(top) || 0, QUICK_MARGIN), maxTop);
    el.style.left = `${nextLeft}px`;
    el.style.top = `${nextTop}px`;
    el.style.bottom = 'auto';
    el.style.right = 'auto';
    return { left: nextLeft, top: nextTop };
}

function applyQuickPos(el) {
    const saved = readQuickPos();
    if (!saved) {
        return;
    }
    // 面板可能还没显示（display:none），拿不到尺寸，先按保存值落位，打开时再夹一次
    el.style.left = `${saved.left}px`;
    el.style.top = `${saved.top}px`;
    el.style.bottom = 'auto';
    el.style.right = 'auto';
}

function resetQuickPos(el) {
    writeQuickPos(null);
    el.style.left = '';
    el.style.top = '';
    el.style.bottom = '';
    el.style.right = '';
}

function toggleQuick() {
    const el = document.getElementById('mr_quick');
    if (!el) {
        return;
    }
    const willOpen = !el.classList.contains('mr-open');
    el.classList.toggle('mr-open', willOpen);
    if (willOpen) {
        const saved = readQuickPos();
        if (saved) {
            placeQuick(el, saved.left, saved.top);
        }
    }
}

function enableQuickDrag() {
    const el = document.getElementById('mr_quick');
    if (!el) {
        return;
    }

    let drag = null;

    const onMove = event => {
        if (!drag) {
            return;
        }
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.active) {
            if (Math.hypot(dx, dy) < 3) {
                return;
            }
            drag.active = true;
            el.classList.add('mr-dragging');
        }
        event.preventDefault();
        placeQuick(el, drag.originLeft + dx, drag.originTop + dy);
    };

    const onUp = () => {
        if (!drag) {
            return;
        }
        const moved = drag.active;
        drag = null;
        el.classList.remove('mr-dragging');
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        if (moved) {
            writeQuickPos({
                left: Number.parseFloat(el.style.left) || 0,
                top: Number.parseFloat(el.style.top) || 0,
            });
        }
    };

    el.addEventListener('pointerdown', event => {
        if (event.pointerType === 'mouse' && event.button !== 0) {
            return;
        }
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !target.closest('.mr-head')) {
            return;
        }
        if (target.closest('input, label, select, textarea, button, a, .mr-switch, .mr-close')) {
            return;
        }
        const rect = el.getBoundingClientRect();
        drag = {
            startX: event.clientX,
            startY: event.clientY,
            originLeft: rect.left,
            originTop: rect.top,
            active: false,
        };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onUp, true);
    });

    el.addEventListener('dblclick', event => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !target.closest('.mr-head')) {
            return;
        }
        resetQuickPos(el);
        toast('悬浮窗位置已复位');
    });

    window.addEventListener('resize', () => {
        const saved = readQuickPos();
        if (saved && el.classList.contains('mr-open')) {
            placeQuick(el, saved.left, saved.top);
        }
    });
}

/* ------------------------------------------------------------------ */
/* 徽标拖动                                                            */
/* ------------------------------------------------------------------ */

const BADGE_POS_STORAGE_KEY = 'meta-request:badge-pos';
// 拖动结束后极短时间内会补发一次 click，用时间窗吞掉它即可；
// 用时间戳而不是布尔值，避免"点击落在别处、永远等不到那次 click"导致之后点不开。
let badgeDragSuppressUntil = 0;

function readBadgePos() {
    try {
        const raw = localStorage.getItem(BADGE_POS_STORAGE_KEY);
        if (!raw) {
            return null;
        }
        const parsed = JSON.parse(raw);
        const left = Number(parsed?.left);
        const top = Number(parsed?.top);
        if (!Number.isFinite(left) || !Number.isFinite(top)) {
            return null;
        }
        return { left, top };
    } catch {
        return null;
    }
}

function writeBadgePos(pos) {
    try {
        if (!pos) {
            localStorage.removeItem(BADGE_POS_STORAGE_KEY);
            return;
        }
        localStorage.setItem(BADGE_POS_STORAGE_KEY, JSON.stringify({
            left: Math.round(Number(pos.left) || 0),
            top: Math.round(Number(pos.top) || 0),
        }));
    } catch {
        /* 隐私模式里存不了，位置只在本次会话有效 */
    }
}

function floatBadge(badge, left, top) {
    badge.classList.add('mr-badge-floating');
    if (badge.parentElement !== document.body) {
        document.body.appendChild(badge);
    }
    const rect = badge.getBoundingClientRect();
    const width = rect.width || 40;
    const height = rect.height || 26;
    const maxLeft = Math.max(QUICK_MARGIN, window.innerWidth - width - QUICK_MARGIN);
    const maxTop = Math.max(QUICK_MARGIN, window.innerHeight - height - QUICK_MARGIN);
    const nextLeft = Math.min(Math.max(Number(left) || 0, QUICK_MARGIN), maxLeft);
    const nextTop = Math.min(Math.max(Number(top) || 0, QUICK_MARGIN), maxTop);
    badge.style.position = 'fixed';
    badge.style.left = `${nextLeft}px`;
    badge.style.top = `${nextTop}px`;
    badge.style.bottom = 'auto';
    badge.style.right = 'auto';
    badge.style.margin = '0';
    return { left: nextLeft, top: nextTop };
}

function dockBadge(badge) {
    writeBadgePos(null);
    badge.classList.remove('mr-badge-floating', 'mr-dragging');
    for (const prop of ['position', 'left', 'top', 'bottom', 'right', 'margin']) {
        badge.style[prop] = '';
    }
    const $form = $('#leftSendForm');
    if ($form.length) {
        $form.append(badge);
    }
}

function applyBadgePos(badge) {
    const saved = readBadgePos();
    if (!saved) {
        return;
    }
    floatBadge(badge, saved.left, saved.top);
}

function enableBadgeDrag() {
    const badge = document.getElementById('mr_badge');
    if (!badge) {
        return;
    }

    let drag = null;

    const onMove = event => {
        if (!drag) {
            return;
        }
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.active) {
            // 手指比鼠标抖得多，阈值分开：免得轻点被当成拖动、面板打不开
            if (Math.hypot(dx, dy) < (drag.touch ? 12 : 6)) {
                return;
            }
            drag.active = true;
            badge.classList.add('mr-dragging');
            floatBadge(badge, drag.originLeft, drag.originTop);
        }
        event.preventDefault();
        floatBadge(badge, drag.originLeft + dx, drag.originTop + dy);
    };

    const onUp = () => {
        if (!drag) {
            return;
        }
        const moved = drag.active;
        drag = null;
        badge.classList.remove('mr-dragging');
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        if (moved) {
            writeBadgePos({
                left: Number.parseFloat(badge.style.left) || 0,
                top: Number.parseFloat(badge.style.top) || 0,
            });
            badgeDragSuppressUntil = Date.now() + 500;
        }
    };

    badge.addEventListener('pointerdown', event => {
        if (event.pointerType === 'mouse' && event.button !== 0) {
            return;
        }
        const rect = badge.getBoundingClientRect();
        drag = {
            startX: event.clientX,
            startY: event.clientY,
            originLeft: rect.left,
            originTop: rect.top,
            touch: event.pointerType !== 'mouse',
            active: false,
        };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onUp, true);
    });

    badge.addEventListener('dblclick', () => {
        dockBadge(badge);
        toast('徽标已复位');
    });

    window.addEventListener('resize', () => {
        const saved = readBadgePos();
        if (saved) {
            floatBadge(badge, saved.left, saved.top);
        }
    });
}

function syncControls() {
    const s = settings();
    $('[data-mr-setting]').each(function () {
        if (this === document.activeElement) {
            return;
        }
        const key = this.getAttribute('data-mr-setting');
        if (key === 'enabled') {
            this.checked = Boolean(s.enabled);
        } else if (key === 'defaultGlobal') {
            this.checked = s.defaultScope === 'global';
        } else if (key === 'header') {
            this.value = s.header;
        } else if (key === 'depth') {
            this.value = String(Number(s.depth) || 0);
        } else if (key === 'position') {
            this.value = String(Number(s.position));
        } else if (key === 'role') {
            this.value = String(Number(s.role));
        }
    });
}

function applySetting(key, element) {
    const s = settings();
    if (key === 'enabled') {
        s.enabled = Boolean(element.checked);
    } else if (key === 'defaultGlobal') {
        s.defaultScope = element.checked ? 'global' : 'chat';
    } else if (key === 'position') {
        s.position = Number(element.value);
    } else if (key === 'depth') {
        s.depth = Math.max(0, Math.min(10000, Number(element.value) || 0));
    } else if (key === 'role') {
        s.role = Number(element.value);
    } else if (key === 'header') {
        s.header = String(element.value);
    }
    saveSettingsDebounced();
    syncInjection();
    syncControls();
    updateBadge();
}

function mountPanels() {
    let $root = $('#mr_settings_root');
    if (!$root.length) {
        $('#extensions_settings2').append('<div id="mr_settings_root" class="mr-settings-root"></div>');
        $root = $('#mr_settings_root');
    }
    $root.html(panelHtml());
    applyCollapsed($root.find('.mr-panel').first(), readCollapsed());

    if (!$('#mr_quick').length) {
        $('body').append(`<div id="mr_quick" class="mr-quick" role="dialog">${panelHtml()}</div>`);
    } else {
        $('#mr_quick').html(panelHtml());
    }

    const quick = document.getElementById('mr_quick');
    if (quick) {
        applyQuickPos(quick);
        quick.querySelectorAll('.mr-head, .mr-fold-hit').forEach(node => {
            node.setAttribute('title', '按住拖动位置，双击复位');
        });
    }

    if (!$('#mr_badge').length && $('#leftSendForm').length) {
        $('#leftSendForm').append(`
            <div id="mr_badge" class="mr-badge" data-mr-action="open" title="元指令（点击管理）">
                <i class="fa-solid fa-bullseye"></i><span class="mr-badge-count">0</span>
            </div>`);
    }

    const badge = document.getElementById('mr_badge');
    if (badge) {
        applyBadgePos(badge);
    }
}

function removeItemFromUi(element, action) {
    const $item = $(element).closest('.mr-item');
    if (!$item.length) {
        return;
    }
    const scope = $item.attr('data-scope');
    const id = $item.attr('data-id');
    if (action === 'delete') {
        removeRequest(scope, id);
        toast('已删除');
    } else if (action === 'move') {
        moveRequest(scope, id);
    }
}

function bindEvents() {
    document.addEventListener('click', event => {
        const target = event.target instanceof Element ? event.target.closest('[data-mr-action]') : null;
        if (!target) {
            if ($('#mr_quick').hasClass('mr-open') && !(event.target instanceof Element && event.target.closest('#mr_quick'))) {
                $('#mr_quick').removeClass('mr-open');
            }
            return;
        }
        const action = target.getAttribute('data-mr-action');
        if (action === 'toggle') {
            return; // 由 change 处理
        }
        if (action === 'fold') {
            const $panel = $(target).closest('.mr-panel');
            if (!$panel.length || $panel.closest('#mr_quick').length) {
                return;
            }
            const collapsed = !$panel.hasClass('mr-collapsed');
            applyCollapsed($panel, collapsed);
            writeCollapsed(collapsed);
            return;
        }
        if (action === 'open') {
            event.stopPropagation();
            if (Date.now() < badgeDragSuppressUntil) {
                badgeDragSuppressUntil = 0;
                return;
            }
            toggleQuick();
            return;
        }
        if (action === 'close') {
            $('#mr_quick').removeClass('mr-open');
            return;
        }
        if (action === 'delete' || action === 'move') {
            removeItemFromUi(target, action);
            return;
        }
        if (action === 'add') {
            const $add = $(target).closest('.mr-add');
            const text = String($add.find('.mr-input').val() ?? '').trim();
            const scope = String($add.find('.mr-add-scope').val() || 'chat');
            if (!text) {
                toast('先写点内容', 'warning');
                return;
            }
            const result = addRequest(text, scope);
            if (!result) {
                toast('内容是空的', 'warning');
                return;
            }
            if (result.duplicate) {
                toast('已经有同样的元指令了', 'warning');
                return;
            }
            $add.find('.mr-input').val('');
            syncInjection();
            refreshUI();
            toast('已添加');
        }
    });

    document.addEventListener('change', event => {
        const element = event.target;
        if (!(element instanceof HTMLElement)) {
            return;
        }
        if (element.getAttribute('data-mr-action') === 'toggle') {
            const $item = $(element).closest('.mr-item');
            if ($item.length) {
                setRequestEnabled($item.attr('data-scope'), $item.attr('data-id'), element.checked);
            }
            return;
        }
        const key = element.getAttribute('data-mr-setting');
        if (key) {
            applySetting(key, element);
        }
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && $('#mr_quick').hasClass('mr-open')) {
            $('#mr_quick').removeClass('mr-open');
        }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && event.target instanceof Element && event.target.classList.contains('mr-input')) {
            const $add = $(event.target).closest('.mr-add');
            $add.find('[data-mr-action="add"]').trigger('click');
        }
    });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

jQuery(async () => {
    try {
        settings();
        mountPanels();
        bindEvents();
        enableQuickDrag();
        enableBadgeDrag();
        hydrateIgnored();
        syncInjection();
        refreshUI();
        syncControls();

        eventSource.on(event_types.MESSAGE_SENT, onMessageSent);
        eventSource.on(event_types.CHAT_CHANGED, () => {
            hydrateIgnored();
            syncInjection();
            refreshUI();
            syncControls();
        });
        eventSource.on(event_types.GENERATION_AFTER_COMMANDS, () => {
            hydrateIgnored();
            syncInjection();
        });

        console.log('[元指令] 已加载');
    } catch (error) {
        console.error('[元指令] 初始化失败', error);
    }
});
