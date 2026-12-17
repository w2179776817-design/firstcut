import './confirm-dialog.css'
import { triggerHaptic } from './haptics'
import { afterExit } from './transitions'

type ConfirmOptions = {
  title: string
  message?: string
  confirmLabel: string
  cancelLabel?: string
}

let count = 0

/**
 * 用原生模态 <dialog> 呈现 M3 Expressive 确认对话框，代替浏览器自带的 confirm()。
 * 只有点了确认按钮才返回 true；点取消、按 Esc 或返回手势都返回 false。
 * 默认焦点在“取消”上，避免误删。
 */
/**
 * 用原生模态 <dialog> 请用户确认一个操作，代替浏览器自带的 confirm()。
 * 只有点了确认按钮才返回 true；点取消、按 Esc 或返回手势都返回 false。
 * 默认焦点在“取消”上，避免手快误删。
 */
export function askConfirm({ title, message, confirmLabel, cancelLabel = '取消' }: ConfirmOptions): Promise<boolean> {
  return new Promise(resolve => {
    const id = 'confirm-dialog-' + ++count
    const dialog = document.createElement('dialog')
    dialog.className = 'confirm-dialog'
    dialog.setAttribute('aria-labelledby', id + '-title')

    const heading = document.createElement('h2')
    heading.id = id + '-title'
    heading.textContent = title
    dialog.append(heading)

    if (message) {
      const text = document.createElement('p')
      text.id = id + '-message'
      text.textContent = message
      dialog.setAttribute('aria-describedby', text.id)
      dialog.append(text)
    }

    const form = document.createElement('form')
    form.method = 'dialog'
    const cancel = document.createElement('button')
    cancel.value = 'cancel'
    cancel.textContent = cancelLabel
    cancel.autofocus = true
    const confirm = document.createElement('button')
    confirm.value = 'confirm'
    confirm.className = 'confirm-primary'
    confirm.textContent = confirmLabel
    form.append(cancel, confirm)
    dialog.append(form)

    // 每次都新建一个弹窗，returnValue 不会残留上一次的选择；Esc 关闭时它是空字符串。
    dialog.addEventListener('close', () => {
      const accepted = dialog.returnValue === 'confirm'
      if (accepted) triggerHaptic('warn')
      dialog.returnValue = ''
      resolve(accepted)
      afterExit(dialog, () => dialog.remove())
    }, { once: true })
    document.body.append(dialog)
    dialog.showModal()
  })
}
