// One cleanup pass for the tray, installer and normal quit. The second quit
// event is allowed to close the window only after cleanup or its deadline.
function createShutdown({ clean, emergency, finish, timeout = 8000 }) {
  let pending
  let released = false
  let started = false
  function request(install = false) {
    if (started) return pending
    started = true
    let timer
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('cleanup timeout')), timeout)
    })
    pending = Promise.race([Promise.resolve().then(clean), limit])
      .catch(() => { try { emergency() } catch {} })
      .finally(() => {
        clearTimeout(timer)
        released = true
        finish(install)
      })
    return pending
  }
  return { request, get started() { return started }, get released() { return released } }
}

module.exports = { createShutdown }
