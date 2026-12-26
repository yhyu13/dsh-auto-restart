// dsh-auto-restart — human-facing restart button in Settings.
// Loaded by the DSH web/desktop client through window.__ModuleLoader__.
(function () {
  'use strict';
  if (window.__dshAutoRestartUiBundle__ === true) return;
  if (!window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') return;
  window.__ModuleLoader__.load({
    id: 'dsh-auto-restart',
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;
      var React = require('react');
      var h = React.createElement;
      var SECTION_ID = 'restart-dsh';
      var COMMAND = '/restart-dsh';

      function PowerIcon(props) {
        var size = props && props.size ? props.size : 22;
        return h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('path', { d: 'M12 3.2v8.6', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
        h('path', { d: 'M7.4 6.3a7.4 7.4 0 1 0 9.2 0', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }));
      }

      function readSessionId(ctx) {
        try {
          var adapter = ctx && ctx.uiSession && ctx.uiSession.adapter;
          var current = adapter && adapter.current;
          var snap = current && typeof current.getSnapshot === 'function' ? current.getSnapshot() : null;
          if (snap) {
            if (typeof snap.key === 'string' && snap.key) return snap.key;
            if (snap.props && typeof snap.props.sessionId === 'string' && snap.props.sessionId) return snap.props.sessionId;
          }
        } catch (_) { /* absent selection */ }
        return '';
      }

      function installAccountMenuRestart(ctx) {
        if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return function () {};
        var scheduled = false;
        function scan() {
          scheduled = false;
          try { injectAccountMenuRestart(ctx); } catch (error) {
            try { console.error('[dsh-auto-restart] account menu enhancement failed', error); } catch (_) { /* ignore */ }
          }
        }
        function schedule() {
          if (scheduled) return;
          scheduled = true;
          Promise.resolve().then(function () { if (scheduled) scan(); });
        }
        var observer = null;
        try {
          observer = new MutationObserver(schedule);
          observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
          scan();
        } catch (_) { observer = null; }
        return function () {
          if (observer) { try { observer.disconnect(); } catch (_) { /* ignore */ } }
        };
      }

      function menuLabel(button) {
        return button && button.querySelector ? button.querySelector('[class*="_itemLabel"]') : null;
      }

      function setMenuLabel(button, text) {
        var label = menuLabel(button);
        if (label) label.textContent = text;
      }

      function closeAccountMenu(menuRoot) {
        try {
          var target = menuRoot || (typeof document !== 'undefined' ? document : null);
          if (target && target.dispatchEvent) {
            target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
          }
        } catch (_) { /* ignore */ }
      }

      function readStoredDraftText(sessionId) {
        try {
          if (typeof localStorage === 'undefined') return '';
          var raw = localStorage.getItem('dsh.conversation.' + sessionId);
          if (!raw) return '';
          var stored = JSON.parse(raw);
          var draft = stored && stored.draft;
          if (typeof draft === 'string') return draft;
          if (draft && typeof draft.text === 'string') return draft.text;
        } catch (_) { /* ignore */ }
        return '';
      }

      function readSessionInputSnapshot(ctx, sessionId) {
        try {
          var sessions = ctx && ctx.sessions;
          var scope = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined;
          if (!scope) return null;
          var conv = typeof scope.get === 'function' ? scope.get('conversation') : null;
          if (!conv || !conv.input || typeof conv.input.for !== 'function') return null;
          var input = conv.input.for(scope);
          var state = input && input.state;
          if (!state || typeof state.getSnapshot !== 'function') return null;
          return state.getSnapshot() || null;
        } catch (_) { return null; }
      }

      function readDraftInfo(ctx, sessionId) {
        var snapshot = readSessionInputSnapshot(ctx, sessionId);
        var text = snapshot && typeof snapshot.draft === 'string' ? snapshot.draft : '';
        var attachments = snapshot && Array.isArray(snapshot.attachmentIds) ? snapshot.attachmentIds.length : 0;
        if (!snapshot) text = readStoredDraftText(sessionId);
        var hasText = text.trim().length > 0;
        return { hasText: hasText, attachmentCount: attachments, hasUnsent: hasText || attachments > 0 };
      }

      function collectAccountStatus(ctx, autoResume) {
        var list = null;
        try { list = ctx && ctx.sessions && ctx.sessions.list ? ctx.sessions.list.getSnapshot() : null; } catch (_) {}
        var ids = list && Array.isArray(list.ids) ? list.ids.slice() : [];
        var byId = list && list.byId ? list.byId : {};
        var archivedIds = [];
        try {
          var workspaceList = ctx && ctx.workspaces && ctx.workspaces.list ? ctx.workspaces.list.getSnapshot() : null;
          archivedIds = workspaceList && Array.isArray(workspaceList.archivedSessionIds) ? workspaceList.archivedSessionIds : [];
        } catch (_) {}
        var archivedSet = {};
        for (var ai = 0; ai < archivedIds.length; ai++) archivedSet[archivedIds[ai]] = true;
        var currentId = readSessionId(ctx);
        if (currentId && ids.indexOf(currentId) < 0) ids.push(currentId);
        var autoEntries = autoResume && Array.isArray(autoResume.entries) ? autoResume.entries : [];
        var autoMap = {};
        for (var a = 0; a < autoEntries.length; a++) {
          var ae = autoEntries[a];
          if (!ae || !ae.sessionId) continue;
          autoMap[ae.sessionId] = ae;
          if (ids.indexOf(ae.sessionId) < 0) ids.push(ae.sessionId);
        }
        var rows = [];
        var runningCount = 0;
        var unsentCount = 0;
        for (var i = 0; i < ids.length; i++) {
          var id = ids[i];
          var summary = byId[id] || {};
          var draft = readDraftInfo(ctx, id);
          if (archivedSet[id]) draft = { hasText: false, attachmentCount: 0, hasUnsent: false };
          var running = summary.running === true;
          if (running) runningCount++;
          if (draft.hasUnsent) unsentCount++;
          var auto = autoMap[id] || null;
          if (!running && !draft.hasUnsent && !auto) continue;
          rows.push({
            id: id,
            title: summary.displayTitle || summary.title || id,
            running: running,
            draft: draft,
            auto: auto,
            updatedAt: typeof summary.updatedAt === 'number' ? summary.updatedAt : 0,
            current: id === currentId,
          });
        }
        rows.sort(function (left, right) {
          var ls = (left.running ? 0 : 2) + (left.current ? -1 : 0);
          var rs = (right.running ? 0 : 2) + (right.current ? -1 : 0);
          if (ls !== rs) return ls - rs;
          if (left.auto && !right.auto) return -1;
          if (!left.auto && right.auto) return 1;
          return (right.updatedAt || 0) - (left.updatedAt || 0);
        });
        return {
          rows: rows,
          runningCount: runningCount,
          unsentCount: unsentCount,
          autoCount: autoResume && Number.isFinite(Number(autoResume.count)) ? Number(autoResume.count) : 0,
          autoLoaded: !!(autoResume && autoResume.loaded),
          autoError: !!(autoResume && autoResume.error),
        };
      }

      function statusBadgeItems(entry) {
        var items = [];
        if (entry.running) items.push({ text: '进行中', running: true });
        if (entry.draft && entry.draft.hasText) items.push({ text: '未发文字', running: false });
        if (entry.draft && entry.draft.attachmentCount > 0) items.push({ text: '未发附件×' + entry.draft.attachmentCount, running: false });
        if (entry.auto) items.push({ text: '自动续跑', running: false });
        return items;
      }

      function statusDetailText(entry) {
        var parts = [];
        if (entry.running) parts.push('进行中');
        if (entry.draft && entry.draft.hasText) parts.push('有未发送文字');
        if (entry.draft && entry.draft.attachmentCount > 0) parts.push('有 ' + entry.draft.attachmentCount + ' 个未发送附件（图片/文件）');
        if (entry.auto) parts.push('已注册重启后自动输出' + (entry.auto.promptPreview ? '：' + entry.auto.promptPreview : ''));
        return parts.join('；');
      }

      function paintAccountStatus(ctx, statusEl, signOutWrap) {
        var state = collectAccountStatus(ctx, statusEl.__dshAutoResume || { loaded: false, error: false, count: 0, entries: [] });
        var summary = statusEl.querySelector('[data-dsh-account-status-summary="true"]');
        var autoLine = statusEl.querySelector('[data-dsh-account-status-auto="true"]');
        var rowsEl = statusEl.querySelector('[data-dsh-account-status-rows="true"]');
        if (summary) {
          while (summary.firstChild) summary.removeChild(summary.firstChild);
          var runningCountEl = document.createElement('span');
          runningCountEl.setAttribute('data-dsh-account-status-running-count', 'true');
          runningCountEl.textContent = '进行中 ' + state.runningCount;
          runningCountEl.style.cssText = state.runningCount > 0 ? 'color:#16a34a; font-weight:600;' : 'opacity:.72;';
          summary.appendChild(runningCountEl);
          summary.appendChild(document.createTextNode(' · '));
          var unsentCountEl = document.createElement('span');
          unsentCountEl.setAttribute('data-dsh-account-status-unsent-count', 'true');
          unsentCountEl.textContent = '未发送 ' + state.unsentCount;
          unsentCountEl.style.cssText = 'opacity:.72;';
          summary.appendChild(unsentCountEl);
        }
        if (autoLine) {
          if (!state.autoLoaded) autoLine.textContent = '重启后自动输出：查询中…';
          else if (state.autoError) autoLine.textContent = '重启后自动输出：状态不可用';
          else autoLine.textContent = '重启后自动输出：' + state.autoCount + ' 个会话';
        }
        if (!rowsEl) return;
        while (rowsEl.firstChild) rowsEl.removeChild(rowsEl.firstChild);
        if (!state.rows.length) {
          var empty = document.createElement('div');
          empty.setAttribute('data-dsh-account-status-empty', 'true');
          empty.style.cssText = 'padding:2px 8px; opacity:.55;';
          empty.textContent = '没有进行中、未发送或自动续跑的会话';
          rowsEl.appendChild(empty);
          return;
        }
        for (var i = 0; i < state.rows.length; i++) {
          (function (entry) {
            var rowWrap = signOutWrap.cloneNode(true);
            rowWrap.setAttribute('data-dsh-account-status-row', 'true');
            var btn = rowWrap.querySelector('button[role="menuitem"]');
            if (!btn) return;
            btn.removeAttribute('aria-keyshortcuts');
            btn.removeAttribute('aria-haspopup');
            btn.removeAttribute('data-dsh-automatic-focus');
            btn.setAttribute('data-dsh-account-status-link', entry.id);
            btn.style.width = '100%';
            btn.style.maxWidth = '100%';
            btn.style.boxSizing = 'border-box';
            btn.style.fontSize = '12px';
            var icon = btn.querySelector('[class*="_itemIcon"]');
            if (icon) {
              icon.innerHTML = '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><circle cx="5" cy="5" r="4" fill="currentColor"/></svg>';
              icon.style.opacity = entry.running ? '1' : '0.55';
              if (entry.running) icon.style.color = '#16a34a';
            }
            var label = menuLabel(btn);
            if (label) {
              label.textContent = entry.title;
              label.style.flex = '1 1 auto';
              label.style.minWidth = '0';
              label.style.overflow = 'hidden';
              label.style.textOverflow = 'ellipsis';
              label.style.whiteSpace = 'nowrap';
            }
            var badge = document.createElement('span');
            badge.setAttribute('data-dsh-account-status-badge', 'true');
            badge.style.cssText = 'flex:0 0 auto; margin-left:auto; display:inline-flex; align-items:center; gap:4px; font-size:10px; white-space:nowrap;';
            var badgeItems = statusBadgeItems(entry);
            for (var bi = 0; bi < badgeItems.length; bi++) {
              var chip = document.createElement('span');
              chip.textContent = badgeItems[bi].text;
              chip.setAttribute('data-dsh-account-status-chip', badgeItems[bi].running ? 'running' : 'muted');
              chip.style.cssText = badgeItems[bi].running ? 'color:#16a34a; font-weight:600;' : 'opacity:.62;';
              badge.appendChild(chip);
            }
            btn.appendChild(badge);
            btn.title = '打开会话：' + entry.title + (statusDetailText(entry) ? '\n' + statusDetailText(entry) : '');
            btn.addEventListener('click', function (event) {
              event.preventDefault();
              event.stopPropagation();
              try { ctx.uiWorkspace.openSession(entry.id); } catch (_) { /* ignore */ }
              closeAccountMenu(statusEl.parentElement);
            });
            rowsEl.appendChild(rowWrap);
          })(state.rows[i]);
        }
      }

      function buildAccountStatus(ctx, signOutWrap) {
        var el = document.createElement('div');
        el.setAttribute('data-dsh-account-status', 'true');
        el.setAttribute('role', 'group');
        el.setAttribute('aria-label', '重启前的会话状态');
        el.style.cssText = 'margin:4px 0 2px; padding:7px 0 5px; border-top:1px solid rgba(128,128,128,.24); display:block; font-size:11px; line-height:1.5; box-sizing:border-box; min-width:210px; max-width:270px;';
        var summary = document.createElement('div');
        summary.setAttribute('data-dsh-account-status-summary', 'true');
        summary.style.cssText = 'padding:0 8px; opacity:.72; font-weight:500;';
        el.appendChild(summary);
        var autoLine = document.createElement('div');
        autoLine.setAttribute('data-dsh-account-status-auto', 'true');
        autoLine.style.cssText = 'padding:0 8px; opacity:.72;';
        autoLine.textContent = '重启后自动输出：查询中…';
        el.appendChild(autoLine);
        var rows = document.createElement('div');
        rows.setAttribute('data-dsh-account-status-rows', 'true');
        rows.style.cssText = 'margin-top:3px; display:flex; flex-direction:column; gap:1px;';
        el.appendChild(rows);
        el.__dshAutoResume = { loaded: false, error: false, count: 0, entries: [] };
        paintAccountStatus(ctx, el, signOutWrap);
        try {
          fetch('/dsh-auto-restart/status', { credentials: 'same-origin', cache: 'no-store' })
            .then(function (response) {
              if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : '0'));
              return response.json();
            })
            .then(function (body) {
              if (!el.isConnected) return;
              var auto = body && body.autoResume ? body.autoResume : null;
              el.__dshAutoResume = auto ? { loaded: true, error: false, count: Number(auto.count) || 0, entries: Array.isArray(auto.entries) ? auto.entries : [] } : { loaded: true, error: true, count: 0, entries: [] };
              el.__dshRequest = body && body.request ? body.request : null;
              paintAccountStatus(ctx, el, signOutWrap);
              updateAccountRestartButton(el);
            })
            .catch(function () {
              if (!el.isConnected) return;
              el.__dshAutoResume = { loaded: true, error: true, count: 0, entries: [] };
              paintAccountStatus(ctx, el, signOutWrap);
            });
        } catch (_) {
          el.__dshAutoResume = { loaded: true, error: true, count: 0, entries: [] };
          paintAccountStatus(ctx, el, signOutWrap);
        }
        return el;
      }

      function updateAccountRestartButton(statusEl) {
        try {
          var root = statusEl && statusEl.parentElement;
          var btn = root && root.querySelector ? root.querySelector('button[data-dsh-account-restart="true"]') : null;
          if (!btn) return;
          var pending = statusEl.__dshRequest && statusEl.__dshRequest.status === 'pending';
          if (pending) {
            setMenuLabel(btn, '取消重启');
            btn.setAttribute('data-dsh-restart-mode', 'cancel');
            btn.disabled = false;
            btn.removeAttribute('aria-disabled');
            btn.title = '取消待执行的重启（5 秒内可取消）';
          }
        } catch (_) { /* ignore */ }
      }

      function injectAccountMenuRestart(ctx) {
        if (typeof document === 'undefined' || !document.querySelectorAll) return false;
        var candidates = document.querySelectorAll('button[role="menuitem"]');
        var signOut = null;
        for (var i = 0; i < candidates.length; i++) {
          var text = (candidates[i].textContent || '').replace(/\s+/g, ' ').trim();
          if (text === '退出登录') { signOut = candidates[i]; break; }
        }
        if (!signOut) return false;
        var wrap = signOut.parentElement;
        if (!wrap || !wrap.parentElement) return false;
        var menuRoot = wrap.parentElement;
        var restartButton = menuRoot.querySelector('button[data-dsh-account-restart="true"]');
        var statusEl = menuRoot.querySelector('[data-dsh-account-status="true"]');
        if (restartButton && statusEl) return true;
        if (!statusEl) {
          statusEl = buildAccountStatus(ctx, wrap);
          if (restartButton && restartButton.parentElement && restartButton.parentElement.parentElement === menuRoot) {
            menuRoot.insertBefore(statusEl, restartButton.parentElement);
          } else {
            menuRoot.appendChild(statusEl);
          }
        }
        if (restartButton) return true;
        var clone = wrap.cloneNode(true);
        var button = clone.querySelector('button[role="menuitem"]');
        if (!button) return false;
        button.setAttribute('data-dsh-account-restart', 'true');
        button.setAttribute('data-dsh-restart-mode', 'restart');
        button.removeAttribute('aria-keyshortcuts');
        button.removeAttribute('aria-haspopup');
        button.removeAttribute('data-dsh-automatic-focus');
        setMenuLabel(button, '重启 DSH');
        button.title = '重启 DSH（有其他会话或任务活动时会等待空闲后执行）';
        var icon = button.querySelector('[class*="_itemIcon"]');
        if (icon) icon.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false"><path d="M12 3.2v8.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M7.4 6.3a7.4 7.4 0 1 0 9.2 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
        button.addEventListener('click', function (event) {
          event.preventDefault();
          event.stopPropagation();
          if (button.disabled) return;
          var sessionId = readSessionId(ctx);
          if (!sessionId) {
            setMenuLabel(button, '请先打开一个会话');
            return;
          }
          var isCancel = button.getAttribute('data-dsh-restart-mode') === 'cancel';
          var commandLine = isCancel ? '/restart-dsh-cancel' : COMMAND;
          button.disabled = true;
          button.setAttribute('aria-disabled', 'true');
          setMenuLabel(button, isCancel ? '正在取消…' : '正在重启…');
          Promise.resolve().then(function () {
            return ctx.remote.commands.execute(sessionId, commandLine, []);
          }).then(function (result) {
            if (result && result.ok) {
              button.disabled = false;
              button.removeAttribute('aria-disabled');
              if (isCancel) {
                button.setAttribute('data-dsh-restart-mode', 'restart');
                setMenuLabel(button, '重启 DSH');
                button.title = '重启 DSH（有其他会话或任务活动时会等待空闲后执行）';
              } else {
                button.setAttribute('data-dsh-restart-mode', 'cancel');
                setMenuLabel(button, '取消重启');
                button.title = '取消待执行的重启（5 秒内可取消）';
              }
              return;
            }
            var error = result && result.error;
            var detail = error ? (error.message || error.code || String(error)) : '未知错误';
            button.disabled = false;
            button.removeAttribute('aria-disabled');
            button.title = detail;
            setMenuLabel(button, isCancel ? '取消失败，点击重试' : '重启失败，点击重试');
          }).catch(function (error) {
            button.disabled = false;
            button.removeAttribute('aria-disabled');
            button.title = (error && error.message) || String(error);
            setMenuLabel(button, isCancel ? '取消失败，点击重试' : '重启失败，点击重试');
          });
        });
        menuRoot.appendChild(clone);
        return true;
      }

      function hasUnsentDraft(ctx) {
        try {
          var ids = [];
          try {
            var list = ctx && ctx.sessions && ctx.sessions.list ? ctx.sessions.list.getSnapshot() : null;
            ids = list && Array.isArray(list.ids) ? list.ids.slice() : [];
          } catch (_) {}
          var currentId = readSessionId(ctx);
          if (currentId && ids.indexOf(currentId) < 0) ids.push(currentId);
          var archivedSet = {};
          try {
            var ws = ctx && ctx.workspaces && ctx.workspaces.list ? ctx.workspaces.list.getSnapshot() : null;
            var archivedIds = ws && Array.isArray(ws.archivedSessionIds) ? ws.archivedSessionIds : [];
            for (var ai = 0; ai < archivedIds.length; ai++) archivedSet[archivedIds[ai]] = true;
          } catch (_) {}
          for (var i = 0; i < ids.length; i++) {
            if (archivedSet[ids[i]]) continue;
            var draft = readDraftInfo(ctx, ids[i]);
            if (draft && draft.hasUnsent) return true;
          }
          return false;
        } catch (_) { return false; }
      }

      function installHumanBusyReporting(ctx) {
        if (typeof document === 'undefined' || typeof setInterval !== 'function' || typeof fetch !== 'function') return function () {};
        var lastKeyAt = 0;
        var lastSent = false;
        function onKey() { lastKeyAt = Date.now(); }
        var listen = function (add) {
          var method = add ? 'addEventListener' : 'removeEventListener';
          try { document[method]('keydown', onKey, true); } catch (_) {}
          try { document[method]('input', onKey, true); } catch (_) {}
          try { document[method]('beforeinput', onKey, true); } catch (_) {}
          try { document[method]('compositionupdate', onKey, true); } catch (_) {}
        };
        listen(true);
        function report(value) {
          lastSent = value;
          try {
            fetch('/dsh-auto-restart/human-busy?busy=' + (value ? '1' : '0'), { credentials: 'same-origin', cache: 'no-store' }).catch(function () {});
          } catch (_) {}
        }
        var timer = setInterval(function () {
          var typing = Date.now() - lastKeyAt < 1500;
          var busy = Boolean(typing || hasUnsentDraft(ctx));
          if (busy) report(true);
          else if (lastSent) report(false);
        }, 500);
        return function () {
          try { clearInterval(timer); } catch (_) {}
          listen(false);
          if (lastSent) report(false);
        };
      }

      function makeRestartCommandView(ctx) {
        return function RestartCommandView(props) {
          var node = props && props.node;
          var name = node && typeof node.name === 'string' ? node.name : '';
          var tickState = React.useState(0);
          var setTick = tickState[1];
          var statusState = React.useState({ loaded: false, request: null });
          var status = statusState[0];
          var setStatus = statusState[1];
          var cancelState = React.useState(false);
          var cancelling = cancelState[0];
          var setCancelling = cancelState[1];
          var errorState = React.useState('');
          var commandError = errorState[0];
          var setError = errorState[1];

          React.useEffect(function () {
            if (name !== 'restart-dsh') return undefined;
            var alive = true;
            var count = 0;
            function load() {
              try {
                fetch('/dsh-auto-restart/status', { credentials: 'same-origin', cache: 'no-store' })
                  .then(function (response) { if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : '0')); return response.json(); })
                  .then(function (body) {
                    if (!alive) return;
                    var req = body && body.request && (body.request.status === 'pending' || body.request.status === 'restarting') ? body.request : null;
                    setStatus({ loaded: true, request: req });
                  })
                  .catch(function () { if (alive) setStatus({ loaded: true, request: null }); });
              } catch (_) { if (alive) setStatus({ loaded: true, request: null }); }
            }
            load();
            var timer = setInterval(function () {
              if (!alive) return;
              count++;
              setTick(function (value) { return value + 1; });
              if (count % 2 === 0) load();
            }, 500);
            return function () { alive = false; try { clearInterval(timer); } catch (_) {} };
          }, [name]);

          if (name !== 'restart-dsh') return null;
          var request = status.request;
          if (!request) return null;
          if (request.createdAt && node && typeof node.time === 'number' && Math.abs(request.createdAt - node.time) > 30000) return null;
          var remaining = 0;
          if (request.status === 'pending') {
            var deadline = (request.createdAt || Date.now()) + (Number(request.manualGraceMs) || 5000);
            remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
          }
          var text;
          if (request.status === 'restarting') text = '正在重启…';
          else if (request.mode === 'deferred') text = '重启已登记：等待其他会话或任务空闲后自动重启';
          else if (remaining > 0) text = '重启计划：' + remaining + ' 秒后自动重启';
          else text = '正在等待空闲后重启…';

          function cancel() {
            if (cancelling) return;
            setCancelling(true);
            setError('');
            var sessionId = (props && props.sessionId) || readSessionId(ctx);
            if (!sessionId) { setCancelling(false); setError('没有当前会话'); return; }
            Promise.resolve().then(function () {
              return ctx.remote.commands.execute(sessionId, '/restart-dsh-cancel', []);
            }).then(function (result) {
              if (result && result.ok) {
                setStatus({ loaded: true, request: null });
              } else {
                var err = result && result.error;
                setError(err ? (err.message || err.code || String(err)) : '未知错误');
              }
            }).catch(function (err) {
              setError((err && err.message) || String(err));
            }).then(function () { setCancelling(false); });
          }

          return h('div', { 'data-dsh-restart-commandview': 'true', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', width: '100%', border: '1px solid rgba(128,128,128,.25)', borderRadius: 8, padding: '6px 10px', fontSize: 12, lineHeight: 1.5 } },
            h('span', { style: { color: '#16a34a', fontWeight: 600 } }, '重启 DSH'),
            h('span', { 'data-dsh-restart-countdown': 'true', style: { flex: '1 1 auto' } }, text),
            request.status === 'pending' ? h('button', { type: 'button', 'data-dsh-restart-commandview-cancel': 'true', onClick: cancel, disabled: cancelling, style: { fontFamily: 'inherit', fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,.35)', background: 'transparent', color: 'inherit', cursor: 'pointer' } }, cancelling ? '正在取消…' : '取消重启') : null,
            commandError ? h('span', { role: 'alert', style: { color: '#dc2626', flex: '1 1 100%' } }, commandError) : null);
        };
      }

      function makeSection(ctx) {
        return function RestartSection(props) {
          var sessionState = React.useState(function () { return readSessionId(ctx); });
          var sessionId = sessionState[0];
          var setSessionId = sessionState[1];
          var stepState = React.useState('idle');
          var step = stepState[0];
          var setStep = stepState[1];
          var busyState = React.useState(false);
          var busy = busyState[0];
          var setBusy = busyState[1];
          var messageState = React.useState('');
          var message = messageState[0];
          var setMessage = messageState[1];

          var autoState = React.useState({ loaded: false, error: false, count: 0, entries: [] });
          var autoResume = autoState[0];
          var setAutoResume = autoState[1];
          var requestState = React.useState(null);
          var restartRequest = requestState[0];
          var setRestartRequest = requestState[1];
          var refreshState = React.useState(0);
          var setRefresh = refreshState[1];
          React.useEffect(function () {
            var alive = true;
            function loadAuto() {
              try {
                fetch('/dsh-auto-restart/status', { credentials: 'same-origin', cache: 'no-store' })
                  .then(function (response) { if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : '0')); return response.json(); })
                  .then(function (body) {
                    if (!alive) return;
                    var auto = body && body.autoResume ? body.autoResume : null;
                    setAutoResume(auto ? { loaded: true, error: false, count: Number(auto.count) || 0, entries: Array.isArray(auto.entries) ? auto.entries : [] } : { loaded: true, error: true, count: 0, entries: [] });
                    setRestartRequest(body && body.request && body.request.status === 'pending' ? body.request : null);
                  })
                  .catch(function () { if (alive) setAutoResume({ loaded: true, error: true, count: 0, entries: [] }); });
              } catch (_) { if (alive) setAutoResume({ loaded: true, error: true, count: 0, entries: [] }); }
            }
            loadAuto();
            var fetchTimer = setInterval(loadAuto, 4000);
            var refreshTimer = setInterval(function () { setRefresh(function (value) { return value + 1; }); }, 1000);
            return function () { alive = false; try { clearInterval(fetchTimer); } catch (_) {} try { clearInterval(refreshTimer); } catch (_) {} };
          }, []);

          React.useEffect(function () {
            var adapter = ctx && ctx.uiSession && ctx.uiSession.adapter;
            var current = adapter && adapter.current;
            if (!current || typeof current.subscribe !== 'function') return undefined;
            var update = function () { setSessionId(readSessionId(ctx)); };
            update();
            return current.subscribe(update);
          }, []);

          function submit() {
            if (busy || !sessionId) return;
            setBusy(true);
            setMessage('');
            setStep('busy');
            Promise.resolve().then(function () {
              return ctx.remote.commands.execute(sessionId, COMMAND, []);
            }).then(function (result) {
              if (result && result.ok) {
                setStep('done');
                setRestartRequest({ status: 'pending' });
                setMessage('重启请求已受理：5 秒内可取消；期满后若没有其他活动且未在输入，将自动重启 DeepSeek Harness。');
              } else {
                setStep('error');
                var error = result && result.error;
                var detail = error ? (error.message || error.code || String(error)) : '未知错误';
                setMessage('重启请求失败：' + detail);
              }
            }).catch(function (error) {
              setStep('error');
              setMessage('重启请求失败：' + ((error && error.message) || String(error)));
            }).then(function () { setBusy(false); });
          }

          function cancelRestart() {
            if (busy || !sessionId) return;
            setBusy(true);
            setMessage('');
            Promise.resolve().then(function () {
              return ctx.remote.commands.execute(sessionId, '/restart-dsh-cancel', []);
            }).then(function (result) {
              if (result && result.ok) {
                setRestartRequest(null);
                setStep('idle');
                setMessage('');
              } else {
                var error = result && result.error;
                var detail = error ? (error.message || error.code || String(error)) : '未知错误';
                setStep('error');
                setMessage('取消重启失败：' + detail);
              }
            }).catch(function (error) {
              setStep('error');
              setMessage('取消重启失败：' + ((error && error.message) || String(error)));
            }).then(function () { setBusy(false); });
          }

          var baseButton = {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            border: '1px solid rgba(128,128,128,0.35)',
            background: 'transparent',
            color: 'inherit',
            borderRadius: 8,
            padding: '7px 12px',
            fontSize: 13,
            fontFamily: 'inherit',
            cursor: 'pointer',
          };
          var cardStyle = {
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            padding: 16,
            border: '1px solid rgba(128,128,128,0.28)',
            borderRadius: 12,
            flexWrap: 'wrap',
          };

          var action = null;
          if (step === 'busy') {
            action = h('span', { role: 'status', style: { fontSize: 13, opacity: 0.7 } }, '正在提交重启请求…');
          } else if (step === 'done') {
            action = h('span', { role: 'status', style: { fontSize: 13, lineHeight: 1.6, flex: '1 1 100%' } }, message);
          } else if (step === 'error') {
            action = h('div', { role: 'alert', style: { flex: '1 1 100%', fontSize: 13, lineHeight: 1.6 } },
              h('div', { style: { color: '#dc2626' } }, message),
              h('button', { type: 'button', onClick: submit, style: Object.assign({}, baseButton, { marginTop: 8 }) }, '重试'));
          } else {
            action = h('button', {
              type: 'button',
              onClick: submit,
              disabled: !sessionId,
              'aria-label': '重启 DeepSeek Harness',
              style: Object.assign({}, baseButton, sessionId ? {} : { opacity: 0.5, cursor: 'not-allowed' }),
            }, h(PowerIcon, { size: 16 }), '重启 DSH');
          }

          var restartStatus = collectAccountStatus(ctx, autoResume);
          var statusPanel = h('div', { 'data-dsh-restart-status': 'true', style: { border: '1px solid rgba(128,128,128,0.28)', borderRadius: 12, padding: '10px 12px', marginBottom: 12, fontSize: 12 } },
            h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 6, rowGap: 2 } },
              h('span', { 'data-dsh-restart-running-count': 'true', style: { color: restartStatus.runningCount > 0 ? '#16a34a' : 'inherit', fontWeight: 600 } }, '进行中 ' + restartStatus.runningCount),
              h('span', { style: { opacity: 0.65 } }, '·'),
              h('span', { style: { opacity: 0.72 } }, '未发送 ' + restartStatus.unsentCount),
              h('span', { style: { marginLeft: 'auto', opacity: 0.72 } }, '重启后自动输出：' + (!restartStatus.autoLoaded ? '查询中…' : (restartStatus.autoError ? '状态不可用' : restartStatus.autoCount + ' 个会话')))),
            (restartRequest && restartRequest.status === 'pending')
              ? h('div', { 'data-dsh-restart-pending': 'true', style: { marginTop: 6, display: 'flex', alignItems: 'center', gap: 8 } },
                  h('span', { style: { opacity: 0.72 } }, '已提交手动重启（5 秒内可取消）'),
                  h('button', { type: 'button', 'data-dsh-restart-cancel': 'true', onClick: cancelRestart, disabled: busy, style: Object.assign({}, baseButton, { padding: '4px 8px', fontSize: 12 }) }, '取消重启'))
              : null,
            restartStatus.rows.length === 0
              ? h('div', { style: { opacity: 0.55, marginTop: 6 } }, '没有进行中、未发送或自动续跑的会话')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, marginTop: 6 } }, restartStatus.rows.map(function (entry) {
                  return h('button', {
                    key: entry.id,
                    type: 'button',
                    'data-dsh-restart-status-link': entry.id,
                    title: '打开会话：' + entry.title + (statusDetailText(entry) ? '\n' + statusDetailText(entry) : ''),
                    onClick: function () {
                      try { ctx.uiWorkspace.openSession(entry.id); } catch (_) {}
                      try { if (props && typeof props.close === 'function') props.close(); } catch (_) {}
                    },
                    style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 0, background: 'transparent', color: 'inherit', padding: '5px 6px', borderRadius: 6, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12 },
                  },
                  h('span', { 'data-dsh-restart-status-dot': entry.running ? 'running' : 'muted', style: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', flex: '0 0 auto', background: entry.running ? '#16a34a' : 'rgba(128,128,128,.5)' } }),
                  h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.title),
                  h('span', { 'data-dsh-restart-status-badge': entry.running ? 'running' : 'muted', style: { flex: '0 0 auto', fontSize: 11, color: entry.running ? '#16a34a' : 'inherit', fontWeight: entry.running ? 600 : 400, opacity: entry.running ? 1 : 0.62 } }, statusBadgeItems(entry).map(function (badge) { return badge.text; }).join(' · ')));
                })));

          return h('section', { style: { maxWidth: 640, padding: '8px 0 24px' }, 'data-dsh-restart-section': 'true' },
            h('h2', { style: { fontSize: 16, fontWeight: 600, margin: '0 0 6px' } }, '重启'),
            h('p', { style: { fontSize: 13, opacity: 0.68, lineHeight: 1.55, margin: '0 0 16px' } }, '重启 DeepSeek Harness 以加载刚安装或更新的插件。点一下按钮就会像 Windows 的“重启”一样关闭并重新打开应用，不会退出登录。'),
            statusPanel,
            h('div', { style: cardStyle },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 42, height: 42, borderRadius: 999, border: '1px solid rgba(128,128,128,0.3)', flex: '0 0 auto' } }, h(PowerIcon, { size: 22 })),
              h('div', { style: { flex: '1 1 220px', minWidth: 200 } },
                h('div', { style: { fontSize: 14, fontWeight: 600 } }, '重启 DeepSeek Harness'),
                h('div', { style: { fontSize: 12, opacity: 0.65, lineHeight: 1.5, marginTop: 3 } }, '一次点击立即发起重启；如果有其他 Agent 或后台任务仍在运行，会登记并在确认空闲后自动执行。')),
              action),
            !sessionId && h('div', { style: { fontSize: 12, opacity: 0.65, marginTop: 10 } }, '请先打开一个会话，然后就可以点击重启。'));
        };
      }

      function apply(ctx) {
        var previous = window.__dshAutoRestartUI__;
        if (previous && typeof previous.dispose === 'function') {
          try { previous.dispose(); } catch (_) { /* HMR reload */ }
        }
        var disposers = [];
        function keep(disposer) {
          if (typeof disposer === 'function') disposers.push(disposer);
          else if (disposer && typeof disposer.dispose === 'function') disposers.push(function () { disposer.dispose(); });
        }
        function cleanup() {
          var list = disposers.splice(0);
          for (var i = 0; i < list.length; i++) {
            try { list[i](); } catch (_) { /* ignore */ }
          }
        }
        var RestartSection = makeSection(ctx);
        try {
          keep(ctx.slots.inject('settings.section', function () {
            return ctx.slots.register({
              name: 'settings.section',
              id: SECTION_ID,
              order: -5,
              label: function () { return '重启 DSH'; },
            }, RestartSection);
          }));
        } catch (error) {
          try { console.error('[dsh-auto-restart] failed to register Settings section', error); } catch (_) { /* ignore */ }
        }
        try {
          keep(ctx.slots.inject('settings.section.icon', function () {
            return ctx.slots.register({ name: 'settings.section.icon', id: SECTION_ID }, function RestartNavIcon(props) {
              return h(PowerIcon, { size: props && props.size ? props.size : 16 });
            });
          }));
        } catch (_) { /* optional icon */ }
        try {
          var RestartCommandView = makeRestartCommandView(ctx);
          keep(ctx.slots.inject('conversation.chat.commandview', function () {
            return ctx.slots.register({ name: 'conversation.chat.commandview', key: 'restart-dsh' }, RestartCommandView);
          }));
          keep(ctx.slots.inject('conversation.chat.commandview', function () {
            return ctx.slots.register({ name: 'conversation.chat.commandview', key: 'restart-dsh-cancel' }, function HiddenRestartCommandView() { return null; });
          }));
        } catch (error) {
          try { console.error('[dsh-auto-restart] failed to register command view', error); } catch (_) { /* ignore */ }
        }
        try { keep(installAccountMenuRestart(ctx)); } catch (error) {
          try { console.error('[dsh-auto-restart] failed to install account menu restart', error); } catch (_) { /* ignore */ }
        }
        try { keep(installHumanBusyReporting(ctx)); } catch (error) {
          try { console.error('[dsh-auto-restart] failed to install human busy reporting', error); } catch (_) { /* ignore */ }
        }
        window.__dshAutoRestartUI__ = { dispose: cleanup, diag: { hasRemoteCommands: Boolean(ctx && ctx.remote && ctx.remote.commands && typeof ctx.remote.commands.execute === 'function'), hasSessions: Boolean(ctx && ctx.sessions), hasWorkspaces: Boolean(ctx && ctx.workspaces) } };
        if (ctx && typeof ctx.effect === 'function') {
          try { ctx.effect(function () { return function () { cleanup(); }; }, 'dsh-auto-restart: settings ui'); } catch (_) { /* ignore */ }
        }
        return cleanup;
      }

      exports.name = 'dsh-auto-restart-ui';
      exports.inject = ['sessions', 'workspaces', 'conversation', 'uiWorkspace', 'remote', 'remote.commands', 'uiSession', 'slots'];
      exports.__internals = { collectAccountStatus: collectAccountStatus, statusBadgeItems: statusBadgeItems };
      exports.apply = apply;
      exports.version = '0.1.0';
      return module.exports;
    },
  });
  window.__dshAutoRestartUiBundle__ = true;
})();
