export function createPathMenu(documentRef, openPath, setStatus, writeClipboard, workspaceRoot = null) {
  let active = null;

  function close(session) {
    if (!active || (session && active.session !== session)) return;
    const { menu, outside, onKeydown, onScroll, dismiss } = active;
    active = null;
    documentRef.removeEventListener?.('pointerdown', outside, true);
    documentRef.removeEventListener?.('keydown', onKeydown, true);
    documentRef.removeEventListener?.('scroll', onScroll, true);
    documentRef.defaultView?.removeEventListener?.('resize', dismiss);
    documentRef.defaultView?.removeEventListener?.('blur', dismiss);
    menu.remove();
  }

  function show(session, event, target) {
    if (event.button !== 0 || !session.visible || session.term.getSelection?.() || workspaceRoot?.inert) return;
    close();

    const menu = documentRef.createElement('div');
    menu.className = 'terminal-path-menu';
    menu.setAttribute?.('role', 'menu');
    const preview = documentRef.createElement('div');
    preview.className = 'terminal-path-preview';
    preview.textContent = target;
    preview.title = target;
    menu.appendChild(preview);

    const buttons = [];
    const outside = (e) => {
      if (!menu.contains(e.target)) close();
    };
    const dismiss = () => close();
    const onScroll = (e) => {
      const scrollTarget = e?.target;
      if (!scrollTarget) { close(); return; }
      if (scrollTarget === documentRef || scrollTarget === documentRef.body || scrollTarget === documentRef.documentElement) {
        close();
        return;
      }
      if (session.host && (scrollTarget === session.host || session.host.contains?.(scrollTarget) || scrollTarget.contains?.(session.host))) {
        close();
      }
    };
    const onKeydown = (e) => {
      if (!active || active.menu !== menu) return;
      if (workspaceRoot?.inert) { close(); return; }
      const focused = documentRef.activeElement;
      if (focused && !buttons.includes(focused) && !menu.contains?.(focused)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation?.();
        close();
        session.term.focus();
        return;
      }
      if (!buttons.length) return;
      const current = buttons.indexOf(focused);
      let next = -1;
      if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % buttons.length;
      else if (e.key === 'ArrowUp') next = current <= 0 ? buttons.length - 1 : current - 1;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = buttons.length - 1;
      if (next >= 0) {
        e.preventDefault?.();
        e.stopPropagation?.();
        buttons[next]?.focus?.({ preventScroll: true });
      }
    };

    const actions = [
      ['直接打开', 'open', '按系统默认方式打开，可执行文件会运行'],
      ['打开文件夹', 'folder', '打开目录或文件所在目录'],
    ];
    if (writeClipboard) actions.push(['复制路径', 'copy', '复制该路径到剪贴板']);
    for (const [label, action, title] of actions) {
      const button = documentRef.createElement('button');
      button.type = 'button';
      button.className = 'ctx-item';
      button.setAttribute?.('role', 'menuitem');
      button.textContent = label;
      button.title = title;
      button.addEventListener('click', async () => {
        if (active?.menu !== menu) return;
        close();
        session.term.focus();
        if (action === 'copy') {
          try {
            await writeClipboard(target);
            setStatus?.('已复制路径: ' + target, 'ok');
          } catch (error) {
            setStatus?.('复制路径失败：' + (error?.message || error), 'warn');
          }
          return;
        }
        try {
          await openPath(session.dir || '', target, action);
        } catch (error) {
          setStatus?.('打开路径失败：' + (error?.message || error), 'warn');
        }
      });
      buttons.push(button);
      menu.appendChild(button);
    }

    active = { session, menu, outside, onKeydown, onScroll, dismiss };
    documentRef.body.appendChild(menu);
    const { width, height } = menu.getBoundingClientRect();
    const { clientWidth, clientHeight } = documentRef.documentElement;
    menu.style.left = Math.max(0, Math.min(event.clientX, clientWidth - width)) + 'px';
    menu.style.top = Math.max(0, Math.min(event.clientY, clientHeight - height)) + 'px';
    documentRef.addEventListener?.('pointerdown', outside, true);
    documentRef.addEventListener?.('keydown', onKeydown, true);
    documentRef.addEventListener?.('scroll', onScroll, true);
    documentRef.defaultView?.addEventListener?.('resize', dismiss);
    documentRef.defaultView?.addEventListener?.('blur', dismiss);
    buttons[0]?.focus?.({ preventScroll: true });
  }

  return { show, close };
}
