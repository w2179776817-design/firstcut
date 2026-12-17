// Text inputs match :focus-visible after pointer focus in several browsers.
export function trackKeyboardNavigation() {
  document.addEventListener('keydown', event => {
    if (event.key === 'Tab') document.documentElement.dataset.keyboardNav = ''
  }, true)
  document.addEventListener('pointerdown', () => { delete document.documentElement.dataset.keyboardNav }, true)
}
