export interface CustomSelectOption {
  value: string;
  label: string;
  title?: string;
  searchText?: string;
  disabled?: boolean;
}

export interface CustomSelectExternalController {
  close: (restoreFocus?: boolean) => void;
  containsTarget: (target: EventTarget | null) => boolean;
  isInsideContainer?: (container: Element) => boolean;
  reposition?: () => void;
}

export interface CustomSelectRegistry {
  hasOpen(): boolean;
  close(restoreFocus?: boolean): void;
  closeInside(container: Element | null | undefined, restoreFocus?: boolean): void;
  repositionOpen(): void;
  isEventInsideOpen(ev: Event): boolean;
  registerExternalOpen(controller: CustomSelectExternalController): void;
  clearExternalOpen(controller: CustomSelectExternalController): void;
  onOpenStateChange?: (open: boolean) => void;
}

export interface CustomSelectConfig {
  doc: Document;
  options: readonly CustomSelectOption[];
  value: string;
  onChange: (value: string) => void;
  name?: string;
  id?: string;
  className?: string;
  triggerClassName?: string;
  dataAction?: string;
  dataIndex?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  minMenuWidth?: number;
  maxMenuHeight?: number;
  registry: CustomSelectRegistry;
}

export interface FloatingPopoverOptions {
  minWidth?: number;
  maxHeight?: number;
  gap?: number;
  edgePad?: number;
  preferredSide?: 'bottom' | 'top';
}

type PopoverCapableElement = HTMLElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

let selectInstanceSeq = 0;

function isImeComposingEvent(ev: Event, composingFlag: boolean): boolean {
  const ke = ev as KeyboardEvent & { keyCode?: number; which?: number };
  return (
    composingFlag ||
    ke.isComposing === true ||
    ke.key === 'Process' ||
    ke.keyCode === 229 ||
    ke.which === 229
  );
}

function nodeContains(container: Element | null | undefined, target: EventTarget | null): boolean {
  if (!container || !target) return false;
  if (container === (target as unknown as Element)) return true;
  if (typeof container.contains === 'function') {
    try {
      return container.contains(target as Node);
    } catch {
      return false;
    }
  }
  const withFind = container as Element & { findOne?: (pred: (node: unknown) => boolean) => unknown };
  if (typeof withFind.findOne === 'function') {
    return Boolean(withFind.findOne((node) => node === target));
  }
  return false;
}

export function supportsTopLayerPopover(el: HTMLElement): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    Object.hasOwn(HTMLElement.prototype, 'popover') &&
    typeof (el as PopoverCapableElement).showPopover === 'function'
  );
}

export function showTopLayerPopover(el: HTMLElement): void {
  if (!supportsTopLayerPopover(el)) return;
  if (el.getAttribute('popover') !== 'manual') {
    el.setAttribute('popover', 'manual');
  }
  try {
    const matchesOpen = typeof el.matches === 'function' && el.matches(':popover-open');
    if (!matchesOpen) {
      (el as PopoverCapableElement).showPopover?.();
    }
  } catch {
    // Ignore when element is detached or in synthetic DOM
  }
}

export function hideTopLayerPopover(el: HTMLElement): void {
  if (!supportsTopLayerPopover(el)) return;
  try {
    (el as PopoverCapableElement).hidePopover?.();
  } catch {
    // Ignore when already closed or detached
  }
}

export function createChevronSvg(doc: Document): Element | string {
  if (typeof doc.createElementNS !== 'function') return '▾';
  const NS = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(NS, 'path');
  path.setAttribute('d', 'M4.5 6.25L8 9.75L11.5 6.25');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

export function positionFloatingPopover(
  trigger: HTMLElement,
  menu: HTMLElement,
  opts: FloatingPopoverOptions = {},
): 'bottom' | 'top' | 'hidden' {
  if (
    typeof trigger.getBoundingClientRect !== 'function' ||
    typeof window === 'undefined' ||
    typeof window.innerHeight !== 'number' ||
    typeof window.innerWidth !== 'number'
  ) {
    menu.setAttribute('data-placement', 'bottom');
    return 'bottom';
  }

  const rect = trigger.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return 'hidden';
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = opts.gap ?? 6;
  const edgePad = opts.edgePad ?? 8;
  const capMaxH = opts.maxHeight ?? 260;

  if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
    return 'hidden';
  }

  const scrollHost = typeof trigger.closest === 'function'
    ? (trigger.closest('.modal-body, .settings-drawer-body, .flow-node-popover') as HTMLElement | null)
    : null;
  if (scrollHost && typeof scrollHost.getBoundingClientRect === 'function') {
    const hostRect = scrollHost.getBoundingClientRect();
    if (rect.bottom < hostRect.top + 4 || rect.top > hostRect.bottom - 4) {
      return 'hidden';
    }
  }

  const spaceBelow = Math.max(0, vh - rect.bottom - gap - edgePad);
  const spaceAbove = Math.max(0, rect.top - gap - edgePad);

  menu.style.maxHeight = `${capMaxH}px`;
  const naturalH = Math.min(capMaxH, Math.max(44, menu.scrollHeight || capMaxH));

  let side: 'bottom' | 'top';
  if (opts.preferredSide === 'top') {
    const minLocked = Math.min(naturalH, 110);
    side = spaceAbove >= minLocked || spaceAbove >= spaceBelow ? 'top' : 'bottom';
  } else if (opts.preferredSide === 'bottom') {
    const minLocked = Math.min(naturalH, 110);
    side = spaceBelow >= minLocked || spaceBelow >= spaceAbove ? 'bottom' : 'top';
  } else {
    side = spaceBelow >= naturalH || spaceBelow >= Math.min(160, spaceAbove) ? 'bottom' : 'top';
  }

  const avail =
    side === 'bottom'
      ? Math.max(88, Math.min(capMaxH, spaceBelow))
      : Math.max(88, Math.min(capMaxH, spaceAbove));

  const renderedH = Math.min(naturalH, avail);
  const top =
    side === 'bottom'
      ? Math.ceil(rect.bottom + gap)
      : Math.floor(Math.max(edgePad, rect.top - gap - renderedH));

  const maxAllowedW = Math.max(120, vw - edgePad * 2);
  const width = Math.min(maxAllowedW, Math.max(rect.width, opts.minWidth ?? 0));
  const left = Math.min(Math.max(edgePad, rect.left), Math.max(edgePad, vw - edgePad - width));

  menu.style.position = 'fixed';
  menu.style.inset = 'auto';
  menu.style.margin = '0';
  menu.style.top = `${top}px`;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.width = `${Math.round(width)}px`;
  menu.style.maxHeight = `${Math.round(avail)}px`;
  menu.setAttribute('data-placement', side);
  return side;
}

export function createCustomSelectRegistry(): CustomSelectRegistry {
  let active: CustomSelectExternalController | null = null;

  const registry: CustomSelectRegistry = {
    hasOpen(): boolean {
      return active !== null;
    },
    close(restoreFocus = false): void {
      const current = active;
      if (!current) return;
      active = null;
      registry.onOpenStateChange?.(false);
      current.close(restoreFocus);
    },
    closeInside(container: Element | null | undefined, restoreFocus = false): void {
      if (!active || !container) return;
      if (active.isInsideContainer?.(container)) {
        registry.close(restoreFocus);
      }
    },
    repositionOpen(): void {
      active?.reposition?.();
    },
    isEventInsideOpen(ev: Event): boolean {
      if (!active) return false;
      return active.containsTarget(ev.target);
    },
    registerExternalOpen(controller: CustomSelectExternalController): void {
      if (active && active !== controller) {
        const prev = active;
        active = null;
        prev.close(false);
      }
      active = controller;
      registry.onOpenStateChange?.(true);
    },
    clearExternalOpen(controller: CustomSelectExternalController): void {
      if (active !== controller) return;
      active = null;
      registry.onOpenStateChange?.(false);
    },
  };

  return registry;
}

function appendTextOrNode(doc: Document, parent: Element, child: Element | string): void {
  if (typeof child === 'string') {
    parent.appendChild(doc.createTextNode(child));
  } else {
    parent.appendChild(child);
  }
}

export function createCustomSelect(config: CustomSelectConfig): HTMLElement {
  const {
    doc,
    options,
    onChange,
    name,
    id,
    className,
    triggerClassName,
    dataAction,
    dataIndex,
    ariaLabel,
    ariaLabelledBy,
    disabled = false,
    searchable = false,
    searchPlaceholder = '',
    emptyText = '',
    minMenuWidth,
    maxMenuHeight = 260,
    registry,
  } = config;

  const instanceId = ++selectInstanceSeq;
  const listboxId = `zg-select-list-${instanceId}`;

  let currentValue = config.value;
  let open = false;
  let searchQuery = '';
  let searchComposing = false;
  let highlightedIdx = -1;
  let lockedSide: 'bottom' | 'top' | undefined;
  let cleanupWindowListeners: (() => void) | null = null;

  const findOption = (val: string): CustomSelectOption | undefined =>
    options.find((o) => o.value === val);

  const selectedLabel = (): string => {
    const matched = findOption(currentValue);
    if (matched) return matched.label;
    return currentValue || options[0]?.label || '';
  };

  const wrapper = doc.createElement('div');
  wrapper.className = className ? `zg-select ${className}` : 'zg-select';
  wrapper.setAttribute('data-role', 'custom-select');
  if (name) wrapper.setAttribute('data-select-name', name);

  const trigger = doc.createElement('button') as HTMLButtonElement;
  trigger.setAttribute('type', 'button');
  trigger.className = triggerClassName ? `zg-select-trigger ${triggerClassName}` : 'zg-select-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', listboxId);
  if (name) trigger.setAttribute('name', name);
  if (id) trigger.setAttribute('id', id);
  if (dataAction) trigger.setAttribute('data-action', dataAction);
  if (dataIndex !== undefined) trigger.setAttribute('data-index', dataIndex);
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
  if (ariaLabelledBy) trigger.setAttribute('aria-labelledby', ariaLabelledBy);
  if (disabled) {
    trigger.disabled = true;
    trigger.setAttribute('disabled', '');
  }
  trigger.value = currentValue;

  const valueSpan = doc.createElement('span');
  valueSpan.className = 'zg-select-value';
  valueSpan.appendChild(doc.createTextNode(selectedLabel()));
  if (selectedLabel()) {
    trigger.setAttribute('title', findOption(currentValue)?.title ?? selectedLabel());
  }

  const caretSpan = doc.createElement('span');
  caretSpan.className = 'zg-select-caret';
  caretSpan.setAttribute('aria-hidden', 'true');
  appendTextOrNode(doc, caretSpan, createChevronSvg(doc));

  trigger.appendChild(valueSpan);
  trigger.appendChild(caretSpan);
  wrapper.appendChild(trigger);

  let menuEl: HTMLElement | null = null;
  let searchEl: HTMLInputElement | null = null;
  let listEl: HTMLElement | null = null;
  let visibleOptions: CustomSelectOption[] = [];
  let optionButtons: HTMLButtonElement[] = [];

  const controller: CustomSelectExternalController = {
    close: (restoreFocus = false) => {
      closeMenu(restoreFocus);
    },
    containsTarget: (target: EventTarget | null) =>
      nodeContains(wrapper, target) || nodeContains(menuEl, target),
    isInsideContainer: (container: Element) => nodeContains(container, wrapper),
    reposition: () => reposition(),
  };

  function syncTriggerDisplay(): void {
    const label = selectedLabel();
    valueSpan.textContent = label;
    trigger.value = currentValue;
    const title = findOption(currentValue)?.title ?? label;
    if (title) trigger.setAttribute('title', title);
    else trigger.removeAttribute('title');
  }

  function detachWindowListeners(): void {
    cleanupWindowListeners?.();
    cleanupWindowListeners = null;
  }

  function reposition(): void {
    if (!open || !menuEl) return;
    const placement = positionFloatingPopover(trigger, menuEl, {
      minWidth: minMenuWidth,
      maxHeight: maxMenuHeight,
      preferredSide: lockedSide,
    });
    if (placement === 'hidden') {
      registry.clearExternalOpen(controller);
      closeMenu(false);
      return;
    }
    if (!lockedSide) {
      lockedSide = placement;
    }
  }

  function attachWindowListeners(): void {
    detachWindowListeners();
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onScroll = (ev: Event): void => {
      if (!open || !menuEl) return;
      if (nodeContains(menuEl, ev.target)) return;
      reposition();
    };
    const onResize = (): void => {
      if (!open) return;
      reposition();
    };
    const dialogHost = typeof trigger.closest === 'function' ? trigger.closest('dialog') : null;
    const onDialogAnimEnd = (): void => {
      if (open) reposition();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    dialogHost?.addEventListener?.('animationend', onDialogAnimEnd, { once: true });
    cleanupWindowListeners = () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onResize);
      }
      dialogHost?.removeEventListener?.('animationend', onDialogAnimEnd);
    };
  }

  function updateHighlightClasses(): void {
    optionButtons.forEach((btn, idx) => {
      const isHi = idx === highlightedIdx;
      const isSelected = btn.getAttribute('aria-selected') === 'true';
      btn.className = [
        'zg-select-option',
        isSelected ? 'active' : '',
        isHi ? 'highlighted' : '',
      ]
        .filter(Boolean)
        .join(' ');
    });
    const activeBtn = optionButtons[highlightedIdx];
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ block: 'nearest' });
    }
  }

  function moveHighlight(delta: number): void {
    if (visibleOptions.length === 0) return;
    let next = highlightedIdx;
    for (let i = 0; i < visibleOptions.length; i += 1) {
      next = next < 0
        ? (delta >= 0 ? 0 : visibleOptions.length - 1)
        : (next + delta + visibleOptions.length) % visibleOptions.length;
      if (!visibleOptions[next].disabled) {
        highlightedIdx = next;
        updateHighlightClasses();
        return;
      }
    }
  }

  function selectValue(val: string, commit = true): void {
    currentValue = val;
    syncTriggerDisplay();
    if (open) {
      registry.clearExternalOpen(controller);
      closeMenu(true);
    }
    if (commit) {
      onChange(val);
    }
  }

  function renderOptionList(): void {
    if (!listEl) return;
    const tokens = searchable
      ? searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
      : [];

    visibleOptions = tokens.length === 0
      ? [...options]
      : options.filter((opt) => {
          const hay = (opt.searchText ?? `${opt.label} ${opt.value}`).toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        });

    optionButtons = [];
    const nodes: HTMLElement[] = [];
    let selectedVisibleIdx = -1;

    visibleOptions.forEach((opt, idx) => {
      const isSelected = opt.value === currentValue;
      if (isSelected) selectedVisibleIdx = idx;
      const btn = doc.createElement('button') as HTMLButtonElement;
      btn.setAttribute('type', 'button');
      btn.setAttribute('role', 'option');
      btn.setAttribute('data-value', opt.value);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      btn.setAttribute('title', opt.title ?? opt.label);
      if (opt.disabled) {
        btn.disabled = true;
        btn.setAttribute('disabled', '');
      }

      const labelSpan = doc.createElement('span');
      labelSpan.className = 'zg-select-option-label';
      labelSpan.appendChild(doc.createTextNode(opt.label));
      btn.appendChild(labelSpan);

      if (isSelected) {
        const checkSpan = doc.createElement('span');
        checkSpan.className = 'zg-select-option-check';
        checkSpan.setAttribute('aria-hidden', 'true');
        checkSpan.appendChild(doc.createTextNode('✓'));
        btn.appendChild(checkSpan);
      }

      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation?.();
        if (opt.disabled) return;
        selectValue(opt.value, true);
      });

      btn.addEventListener('pointerenter', () => {
        if (!opt.disabled && highlightedIdx !== idx) {
          highlightedIdx = idx;
          updateHighlightClasses();
        }
      });

      optionButtons.push(btn);
      nodes.push(btn);
    });

    if (nodes.length === 0) {
      highlightedIdx = -1;
      const emptyEl = doc.createElement('div');
      emptyEl.className = 'zg-select-empty';
      emptyEl.appendChild(doc.createTextNode(emptyText || 'No matching options'));
      nodes.push(emptyEl);
    } else if (selectedVisibleIdx >= 0 && !searchable) {
      highlightedIdx = selectedVisibleIdx;
    } else if (highlightedIdx < 0 || highlightedIdx >= visibleOptions.length) {
      highlightedIdx = visibleOptions.findIndex((o) => !o.disabled);
    }

    listEl.replaceChildren(...nodes);
    updateHighlightClasses();
  }

  function closeMenu(restoreFocus = false): void {
    if (!open) return;
    open = false;
    searchQuery = '';
    searchComposing = false;
    highlightedIdx = -1;
    lockedSide = undefined;
    detachWindowListeners();
    trigger.setAttribute('aria-expanded', 'false');
    if (menuEl) {
      hideTopLayerPopover(menuEl);
      if (menuEl.parentNode) {
        menuEl.parentNode.removeChild(menuEl);
      }
      menuEl = null;
    }
    searchEl = null;
    listEl = null;
    visibleOptions = [];
    optionButtons = [];
    if (restoreFocus && typeof trigger.focus === 'function') {
      trigger.focus({ preventScroll: true });
    }
  }

  function openMenu(initialDirection: 'first' | 'last' | 'selected' = 'selected'): void {
    if (disabled || trigger.disabled || open) return;
    registry.registerExternalOpen(controller);
    open = true;
    searchQuery = '';
    searchComposing = false;
    lockedSide = undefined;
    trigger.setAttribute('aria-expanded', 'true');

    const menu = doc.createElement('div');
    menu.className = 'zg-select-menu';
    menu.setAttribute('data-role', 'custom-select-menu');
    if (name) menu.setAttribute('data-select-name', name);
    menu.addEventListener('pointerdown', (ev) => ev.stopPropagation?.());
    menu.addEventListener('pointerup', (ev) => ev.stopPropagation?.());
    menu.addEventListener('click', (ev) => ev.stopPropagation?.());

    if (searchable) {
      const searchWrap = doc.createElement('div');
      searchWrap.className = 'zg-select-search-wrap';
      const input = doc.createElement('input') as HTMLInputElement;
      input.setAttribute('type', 'text');
      input.className = 'zg-select-search';
      input.setAttribute('data-role', 'custom-select-search');
      if (searchPlaceholder) {
        input.setAttribute('placeholder', searchPlaceholder);
        input.setAttribute('aria-label', searchPlaceholder);
      }
      input.setAttribute('autocomplete', 'off');
      input.value = '';

      input.addEventListener('compositionstart', () => {
        searchComposing = true;
      });
      input.addEventListener('compositionend', () => {
        searchComposing = false;
        searchQuery = input.value;
        highlightedIdx = 0;
        renderOptionList();
        reposition();
      });
      input.addEventListener('input', () => {
        searchQuery = input.value;
        highlightedIdx = 0;
        renderOptionList();
        reposition();
      });
      input.addEventListener('keydown', (ev) => {
        if (isImeComposingEvent(ev, searchComposing)) return;
        const ke = ev as KeyboardEvent;
        if (ke.key === 'ArrowDown') {
          ev.preventDefault();
          moveHighlight(1);
        } else if (ke.key === 'ArrowUp') {
          ev.preventDefault();
          moveHighlight(-1);
        } else if (ke.key === 'Enter') {
          ev.preventDefault();
          const targetOpt =
            (highlightedIdx >= 0 ? visibleOptions[highlightedIdx] : undefined) ??
            visibleOptions.find((o) => !o.disabled);
          if (targetOpt && !targetOpt.disabled) {
            selectValue(targetOpt.value, true);
          }
        } else if (ke.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation?.();
          registry.clearExternalOpen(controller);
          closeMenu(true);
        } else if (ke.key === 'Tab') {
          registry.clearExternalOpen(controller);
          closeMenu(false);
        }
      });

      searchWrap.appendChild(input);
      menu.appendChild(searchWrap);
      searchEl = input;
    }

    const list = doc.createElement('div');
    list.setAttribute('id', listboxId);
    list.className = 'zg-select-list';
    list.setAttribute('role', 'listbox');
    menu.appendChild(list);

    menuEl = menu;
    listEl = list;
    renderOptionList();

    if (initialDirection === 'first') {
      highlightedIdx = visibleOptions.findIndex((o) => !o.disabled);
      updateHighlightClasses();
    } else if (initialDirection === 'last') {
      for (let i = visibleOptions.length - 1; i >= 0; i -= 1) {
        if (!visibleOptions[i].disabled) {
          highlightedIdx = i;
          break;
        }
      }
      updateHighlightClasses();
    }

    wrapper.appendChild(menu);
    showTopLayerPopover(menu);
    attachWindowListeners();
    reposition();
    queueMicrotask(() => {
      if (!open || !menuEl) return;
      reposition();
      if (searchable && searchEl) {
        searchEl.focus?.({ preventScroll: true });
      }
    });
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (open && menuEl) reposition();
      });
    }
  }

  trigger.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation?.();
    if (disabled || trigger.disabled) return;
    if (open) {
      registry.clearExternalOpen(controller);
      closeMenu(false);
    } else {
      openMenu('selected');
    }
  });

  trigger.addEventListener('keydown', (ev) => {
    if (disabled || trigger.disabled) return;
    const ke = ev as KeyboardEvent;
    if (ke.key === 'ArrowDown') {
      ev.preventDefault();
      if (!open) openMenu('first');
      else moveHighlight(1);
    } else if (ke.key === 'ArrowUp') {
      ev.preventDefault();
      if (!open) openMenu('last');
      else moveHighlight(-1);
    } else if (ke.key === 'Home' && open) {
      ev.preventDefault();
      highlightedIdx = visibleOptions.findIndex((o) => !o.disabled);
      updateHighlightClasses();
    } else if (ke.key === 'End' && open) {
      ev.preventDefault();
      for (let i = visibleOptions.length - 1; i >= 0; i -= 1) {
        if (!visibleOptions[i].disabled) {
          highlightedIdx = i;
          break;
        }
      }
      updateHighlightClasses();
    } else if (ke.key === 'Enter' || ke.key === ' ') {
      ev.preventDefault();
      if (!open) {
        openMenu('selected');
      } else {
        const picked = highlightedIdx >= 0 ? visibleOptions[highlightedIdx] : undefined;
        if (picked && !picked.disabled) {
          selectValue(picked.value, true);
        } else {
          registry.clearExternalOpen(controller);
          closeMenu(true);
        }
      }
    } else if (ke.key === 'Escape' && open) {
      ev.preventDefault();
      ev.stopPropagation?.();
      registry.clearExternalOpen(controller);
      closeMenu(true);
    } else if (ke.key === 'Tab' && open) {
      registry.clearExternalOpen(controller);
      closeMenu(false);
    }
  });

  // Keep programmatic `.value = ...; dispatch('change')` ergonomic for tests and external scripts.
  trigger.addEventListener('change', () => {
    if (disabled || trigger.disabled) return;
    const nextVal = trigger.value;
    if (nextVal === currentValue) return;
    currentValue = nextVal;
    syncTriggerDisplay();
    onChange(nextVal);
  });

  return wrapper;
}
