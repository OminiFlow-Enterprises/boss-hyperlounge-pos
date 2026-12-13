const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bossPrint", {
  printHtml: (html, deviceName = "bill") =>
    ipcRenderer.invoke("pos:print-html", { html, deviceName }),
  exportPdf: (opts) => ipcRenderer.invoke("pos:export-pdf", opts || {}),
  exportHtmlPdf: (html, opts) => ipcRenderer.invoke("pos:export-html-pdf", { html, landscape: Boolean(opts?.landscape) }),
  printItemWiseSales: () => ipcRenderer.invoke("pos:print-item-wise-sales"),
});

contextBridge.exposeInMainWorld("bossWindow", {
  minimize: () => ipcRenderer.invoke("pos:window", "minimize"),
  maximize: () => ipcRenderer.invoke("pos:window", "maximize"),
  close: () => ipcRenderer.invoke("pos:window", "close"),
});
