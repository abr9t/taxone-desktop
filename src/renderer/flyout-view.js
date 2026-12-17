/**
 * Draws the tray flyout from the state main.js sends (src/tray-state.js).
 * Text goes in through textContent only: file and client names come from
 * disk and the server, never as markup.
 */
(function () {
    const api = window.quework;
    const $ = id => document.getElementById(id);
    let state = null;
    let countdown = null;
    let opened = null;

    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    function actionButton(a) {
        const b = el('button', a.primary ? 'btn primary' : 'btn', a.label);
        b.dataset.action = a.action;
        return b;
    }

    function resumeText(resumeAt) {
        const secs = Math.ceil((resumeAt - Date.now()) / 1000);
        if (secs <= 0) return 'Resuming now';
        if (secs < 90) return `Resuming in ${secs} s`;
        return `Resuming in ${Math.ceil(secs / 60)} min`;
    }

    function render() {
        if (!state) return;
        $('host').textContent = state.serverHost || 'Not signed in';
        $('versionLine').textContent = `Version ${state.version}`;

        const card = $('card');
        card.className = `card ${state.status.kind}`;
        $('statusTitle').textContent = state.status.title;
        $('statusDetail').textContent = state.status.detail || '';
        $('statusDetail').hidden = !state.status.detail;

        const rows = $('rows');
        rows.replaceChildren();
        let throttledDetail = null;
        for (const r of state.rows) {
            const row = el('div', 'row');
            const text = el('div', 'text');
            text.appendChild(el('span', null, r.text));
            if (r.detail) {
                const d = el('span', 'detail', r.detail);
                if (r.resumeAt) throttledDetail = { node: d, resumeAt: r.resumeAt };
                text.appendChild(d);
            }
            row.appendChild(text);
            for (const a of r.actions || []) row.appendChild(actionButton(a));
            rows.appendChild(row);
        }
        rows.hidden = state.rows.length === 0;
        clearInterval(countdown);
        if (throttledDetail) {
            const tick = () => { throttledDetail.node.textContent = `Quework asked us to slow down. ${resumeText(throttledDetail.resumeAt)}.`; };
            tick();
            countdown = setInterval(tick, 1000);
        }

        const folder = $('folder');
        folder.hidden = !state.watchFolder || !state.signedIn;
        if (state.watchFolder) {
            $('folderName').textContent = state.watchFolder.name;
            $('folderName').title = state.watchFolder.path;
        }
        if (!folder.hidden && state.rows.length) folder.classList.add('row'); else folder.classList.remove('row');

        $('update').hidden = !state.update.ready;
        if (state.update.ready) $('updateText').textContent = `Version ${state.update.ready} is ready`;

        const main = $('mainBtn');
        main.dataset.action = state.signedIn ? 'upload-files' : 'sign-in';
        $('mainLabel').textContent = state.signedIn ? 'Upload files' : 'Sign in';

        const recent = $('recent');
        recent.hidden = !state.recent.length;
        const list = $('recentList');
        list.replaceChildren();
        for (const r of state.recent) {
            const item = el('div', 'item');
            const text = el('div', 'text');
            text.appendChild(el('span', 'file', r.file));
            if (r.client) text.appendChild(el('span', 'client', r.client));
            item.appendChild(text);
            item.appendChild(el('span', 'when', r.when));
            list.appendChild(item);
        }

        for (const id of ['footerCheck', 'menuCheck']) {
            const b = $(id);
            b.hidden = !state.update.available;
            b.disabled = state.update.checking;
        }
        $('footerCheck').textContent = state.update.checking ? 'Checking…' : 'Check for updates';

        const al = state.autoLaunch;
        $('menuAutoLaunch').hidden = !al;
        $('menuAutoLaunch').setAttribute('aria-checked', al && al.on ? 'true' : 'false');
        $('autoLaunchNote').hidden = !(al && al.disabledElsewhere);
        $('menuSignOut').textContent = state.signedIn ? 'Sign out' : 'Sign in';
        $('menuSignOut').dataset.action = state.signedIn ? 'sign-out' : 'sign-in';

        reportHeight();
    }

    // The panel's own content height plus the body's 16px padding top and
    // bottom. Not the document's height: that is at least the window's, so
    // the flyout could grow but never shrink back.
    function reportHeight() {
        api.reportHeight($('panel').scrollHeight + 32);
    }

    function setMenu(open) {
        $('menu').hidden = !open;
        $('moreBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) {
            const first = $('menu').querySelector('button:not([hidden])');
            if (first) first.focus();
        }
        reportHeight();
    }

    document.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) {
            if (!$('menu').hidden && !e.target.closest('#menu')) setMenu(false);
            return;
        }
        if (btn.id === 'moreBtn') {
            setMenu($('menu').hidden);
            return;
        }
        if (btn.dataset.action) {
            setMenu(false);
            api.action(btn.dataset.action);
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (!$('menu').hidden) {
                setMenu(false);
                $('moreBtn').focus();
            } else {
                api.action('close');
            }
        }
        if (!$('menu').hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            const items = [...$('menu').querySelectorAll('button:not([hidden])')];
            const at = items.indexOf(document.activeElement);
            const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
            items[next].focus();
            e.preventDefault();
        }
    });

    // openCount goes up each time the window is shown: close the menu left
    // open last time, but not on the progress updates in between.
    function receive(s) {
        if (!s) return;
        const reopened = opened !== null && s.openCount !== opened;
        opened = s.openCount;
        state = s;
        if (reopened) setMenu(false);
        render();
    }
    api.onState(receive);
    api.getState().then(receive);
})();
