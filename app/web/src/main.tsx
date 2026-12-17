import './styles.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import RouteBoundary from './RouteBoundary'
import { trackKeyboardNavigation } from './home/keyboardNavigation'
import { initTheme } from './theme'

// 弹出层（popover）2025 年才全面普及；只有不支持的旧浏览器才加载补丁
if (!Object.hasOwn(HTMLElement.prototype, 'popover')) void import('@oddbird/popover-polyfill')

initTheme()
trackKeyboardNavigation()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouteBoundary>
      <App />
    </RouteBoundary>
  </StrictMode>,
)
