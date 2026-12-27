let onInstall = () => {}

function setupAutoUpdater(mainWindow) {
  const { autoUpdater } = require('electron-updater')
  const { app } = require('electron')
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false

  const send = (event, data) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('updater:' + event, data)
    }
  }

  if (app.isPackaged && process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE) {
    try {
      const { createReporter, trackUpdates, postEvent } = require('./update-stats')
      const api = require('./api-client')
      const reporter = createReporter({
        dir: require('./settings-manager').getDataDir(),
        version: app.getVersion(),
        access: () => api.getTokens()?.access,
        send: (token, event) => postEvent(api.API_BASE, token, event),
      })
      onInstall = trackUpdates({ updater: autoUpdater, app, reporter })
    } catch { /* Reporting is optional. Leave the updater available. */ }
  }

  autoUpdater.on('checking-for-update', () => send('status', { event: 'checking' }))
  autoUpdater.on('update-not-available', () => send('status', { event: 'latest' }))
  autoUpdater.on('error', err => {
    if (err.message?.includes('null byte') || err.message?.includes('YAML')) return
    send('status', { event: 'error', message: err.message })
  })
  autoUpdater.on('update-available', info => send('status', { event: 'available', version: info.version }))
  autoUpdater.on('download-progress', p => send('progress', { percent: Math.round(p.percent) }))
  autoUpdater.on('update-downloaded', info => send('status', { event: 'downloaded', version: info.version }))

  // Start checking after 5 seconds
  setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 5000)

  // Re-check every 2 hours
  setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 2 * 60 * 60 * 1000)
}

function installUpdate() {
  onInstall()
  // The caller has already disconnected the tunnel and released the window.
  // A deliberate click installs silently and relaunches. Tray exit stays closed.
  require('electron-updater').autoUpdater.quitAndInstall(true, true)
}

module.exports = { setupAutoUpdater, installUpdate }
