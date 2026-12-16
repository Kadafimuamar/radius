import assert from 'node:assert/strict'

/** Isolated native control, deliberately register after preparation has begun. */
export async function exercisePreparationRegistration({ evaluate, report, save }) {
  report.preparationRegistration = await evaluate(`(async()=>{
    const {e}=globalThis.__memoryFixture,fs=process.mainModule.require('node:fs'),p=process.mainModule.require('node:path');
    const file=p.join(process.cwd(),'preparation-registration.html');fs.writeFileSync(file,'<!doctype html><body>Registration race</body>');
    const cases=[];
    for(const warm of [false,true])for(const timing of ['before','during','after','none']){
      const host=new e.BrowserWindow({show:false,paintWhenInitiallyHidden:false});
      const source=new e.BrowserWindow({show:false,paintWhenInitiallyHidden:false});
      try{
        await Promise.all([host.loadFile(file),source.loadFile(file)]);
        if(!source.setBrowserWindowPresentationHost(host))throw Error('Presentation binding failed');
        if(warm){
          if(!await host.prepareBrowserWindowPresentation(source))throw Error('Warm-up preparation failed');
          if(!host.presentBrowserViewportSource(source)||!host.presentBrowserViewportSource(host))throw Error('Warm-up selection failed');
        }
        const initial=source.webContents.getRestorableHostState();
        let registered=null;
        if(timing==='before')registered=source.webContents.registerRestorableHost();
        const pending=host.prepareBrowserWindowPresentation(source);
        if(timing==='during')registered=source.webContents.registerRestorableHost();
        const ready=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('timeout'),5000))]);
        if(timing==='after')registered=source.webContents.registerRestorableHost();
        const protectedBeforeCommit=source.webContents.getBrowserResourceState().hasPendingHostActivity;
        const committed=ready===true&&host.presentBrowserViewportSource(source);
        const protectedAfterCommit=source.webContents.getBrowserResourceState().hasPendingHostActivity;
        cases.push({warm,timing,registered,initial,ready,committed,protectedBeforeCommit,protectedAfterCommit,after:source.webContents.getRestorableHostState()});
      }finally{if(!source.isDestroyed())source.destroy();if(!host.isDestroyed())host.destroy()}
    }
    const invalidations=[];
    for(const timing of ['during','after'])for(const invalidation of ['navigation','detach']){
      const host=new e.BrowserWindow({show:false,paintWhenInitiallyHidden:false});
      const source=new e.BrowserWindow({show:false,paintWhenInitiallyHidden:false});
      try{
        await Promise.all([host.loadFile(file),source.loadFile(file)]);
        if(!source.setBrowserWindowPresentationHost(host))throw Error('Presentation binding failed');
        const pending=host.prepareBrowserWindowPresentation(source);
        if(timing==='after'&&!await pending)throw Error('Initial preparation failed');
        if(!source.webContents.registerRestorableHost())throw Error('Registration failed');
        if(invalidation==='navigation'){
          await source.loadFile(file);
          if(source.webContents.getRestorableHostState().registered)throw Error('Navigation did not revoke registration');
          if(!source.webContents.registerRestorableHost())throw Error('Replacement registration failed');
        }else if(!source.setBrowserWindowPresentationHost(null))throw Error('Detach failed');
        const ready=await pending,committed=host.presentBrowserViewportSource(source);
        const protectedAfterCancel=source.webContents.getBrowserResourceState().hasPendingHostActivity;
        invalidations.push({timing,invalidation,ready,committed,protectedAfterCancel});
      }finally{if(!source.isDestroyed())source.destroy();if(!host.isDestroyed())host.destroy()}
    }
    return {electron:process.versions.electron,cases,invalidations};
  })()`)
  save()
  assert(report.preparationRegistration.cases.every(item => item.ready === true && item.committed === true
    && item.protectedBeforeCommit === true && item.protectedAfterCommit === false
    && (item.timing === 'none' || item.registered === true)), 'First same-document registration must not cancel native preparation')
  assert(report.preparationRegistration.invalidations.every(item => item.committed === false
    && item.protectedAfterCancel === false && item.ready === (item.timing === 'after')),
  'Navigation and detachment must still invalidate preparation and release protection')
}
