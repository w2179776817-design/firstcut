// jsdom's own XMLHttpRequest bypasses the harness's window.fetch wrapper, which carries the login
// cookie, records writes and can pause a request mid-flight. Uploads with progress use XHR in the app,
// so the DOM harnesses route XHR through that same wrapper. Progress is reported once, before load.
module.exports = function installXhrViaFetch(w) {
  w.XMLHttpRequest = class {
    constructor() { this.upload = {}; this.readyState = 0; this.status = 0; this.responseText = ''; this.finished = false }
    open(method, url) { this.method = method; this.url = url; this.readyState = 1 }
    setRequestHeader(name, value) { (this.headers ??= {})[name] = value }
    abort() {
      if (this.finished) return
      this.finished = true
      this.onabort?.(new w.Event('abort'))
    }
    send(body) {
      Promise.resolve()
        .then(() => w.fetch(this.url, { method: this.method, body, headers: this.headers }))
        .then(async response => {
          const text = await response.text()
          if (this.finished) return
          this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 1 })
          this.status = response.status; this.responseText = text; this.readyState = 4; this.finished = true
          this.onload?.(new w.Event('load'))
        }, () => {
          if (this.finished) return
          this.finished = true
          this.onerror?.(new w.Event('error'))
        })
    }
  }
}
