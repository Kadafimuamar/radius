import assert from 'node:assert/strict'

/** Isolated native control, deliberately register after preparation has begun. */
export async function exercisePreparationRegistration({ evaluate, report, save }) {
  report.preparationRegistration = await evaluate(`(async()=>{
    const {e}=globalThis.__memoryFixture,fs=process.mainModule.require('node:fs'),p=process.mainModule.require('node:path');
    const file=p.join(process.cwd(),'preparation-registration.html');fs.writeFileSync(file,'<!doctype html><body>Registration race</body>');
    const cases=[];
    for(const timing of ['before','during','none']){
      const host=new e.BrowserWindow({show:false,paintWhenInitiallyHidden:false});
      const source=new e.BrowserWindow({show:false,paintWhenInitiallyHidden:false});
      try{
        await Promise.all([host.loadFile(file),source.loadFile(file)]);
        if(!source.setBrowserWindowPresentationHost(host))throw Error('Presentation binding failed');
        const initial=source.webContents.getRestorableHostState();
        let registered=null;
        if(timing==='before')registered=source.webContents.registerRestorableHost();
        const pending=host.prepareBrowserWindowPresentation(source);
        if(timing==='during')registered=source.webContents.registerRestorableHost();
        const ready=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('timeout'),5000))]);
        cases.push({timing,registered,initial,ready,after:source.webContents.getRestorableHostState()});
      }finally{if(!source.isDestroyed())source.destroy();if(!host.isDestroyed())host.destroy()}
    }
    return {electron:process.versions.electron,cases};
  })()`)
  save()
  assert(report.preparationRegistration.cases.every(item => item.ready === true
    && (item.timing === 'none' || item.registered === true)), 'First same-document registration must not cancel native preparation')
}
