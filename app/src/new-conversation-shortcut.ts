/** Persistent v-show/teleported dialogs must not block shortcuts while hidden. */
export function hasVisibleNewConversationOverlay(elements: Iterable<Pick<Element, 'getClientRects'>>): boolean {
  return Array.from(elements).some(element => element.getClientRects().length > 0)
}

export function isNewConversationShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'repeat' | 'defaultPrevented' | 'isComposing'>) {
  return event.key.toLowerCase() === 'n' && event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey
    && !event.repeat && !event.defaultPrevented && !event.isComposing
}
