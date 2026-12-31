/**
 * The key belongs to text composition, for example an input method: it ends or changes the composition and does nothing else.
 * Safari sends the key that ends a composition after `compositionend`, so `isComposing` is already false; only the key code
 * 229 still tells.
 */
export const isCompositionKey = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;
