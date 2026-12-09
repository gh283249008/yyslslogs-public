const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('yysls',{
  monitorSettings:value=>ipcRenderer.invoke('monitor-settings',value),
  monitorLayout:(count,editing)=>ipcRenderer.send('monitor-layout',count,editing),
  captureFolder:choose=>ipcRenderer.invoke('capture-folder',choose===true),
  subscribe:fn=>{const cb=(_,v)=>fn(v);ipcRenderer.on('state',cb);ipcRenderer.send('ready');return()=>ipcRenderer.removeListener('state',cb);},
  subscribeBuff:fn=>{const cb=(_,v)=>fn(v);ipcRenderer.on('buff-state',cb);ipcRenderer.send('buff-ready');return()=>ipcRenderer.removeListener('buff-state',cb);},
  subscribeBossHp:fn=>{const cb=(_,v)=>fn(v);ipcRenderer.on('boss-hp-state',cb);ipcRenderer.send('boss-hp-ready');return()=>ipcRenderer.removeListener('boss-hp-state',cb);},
  bossHpMarkers:markers=>ipcRenderer.invoke('boss-hp-markers',markers),
  bossHpContextMenu:info=>ipcRenderer.invoke('boss-hp-context-menu',info),
  bossHpAction:action=>ipcRenderer.invoke('boss-hp-action',action),
  bossHpMoveResize:patch=>ipcRenderer.send('boss-hp-move-resize',patch),
  command:action=>{if(['lock','hide','quit','replay','live','toggle-buff-window','toggle-buff-lock','toggle-boss-hp-window','toggle-boss-hp-lock'].includes(action))ipcRenderer.send('command',action);}
});
