'use strict';
// Run with the project's Electron runtime; the vector is the single editable source.
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const base = path.resolve(__dirname, '..');
const scratch = path.join(base, '../tmp/icon-render');
fs.mkdirSync(scratch, {recursive:true});
app.setPath('userData', scratch);
app.setPath('sessionData', scratch);
app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false, webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await win.loadURL('about:blank');
  const svg = fs.readFileSync(path.join(base, 'build/pannest.svg')).toString('base64');
  const sizes = [16,20,24,32,40,48,64,96,128,256,512];
  const images = await win.webContents.executeJavaScript(`(async()=>{
    const image=new Image(); image.src='data:image/svg+xml;base64,${svg}'; await image.decode();
    return ${JSON.stringify(sizes)}.map(size=>{
      const canvas=document.createElement('canvas'); canvas.width=canvas.height=size;
      const ctx=canvas.getContext('2d');ctx.imageSmoothingQuality='high';ctx.drawImage(image,0,0,size,size);
      return canvas.toDataURL().split(',')[1];
    });
  })()`);
  const frames = images.map(image=>Buffer.from(image,'base64'));
  fs.mkdirSync(path.join(base,'public'),{recursive:true});
  fs.writeFileSync(path.join(base,'public/pannest.png'),frames.pop());
  const header = Buffer.alloc(6+16*frames.length);
  header.writeUInt16LE(1,2); header.writeUInt16LE(frames.length,4);
  let offset=header.length;
  for(const [i,frame] of frames.entries()){
    const pos=6+16*i;
    header[pos]=header[pos+1]=sizes[i]%256;
    header.writeUInt16LE(1,pos+4);header.writeUInt16LE(32,pos+6);
    header.writeUInt32LE(frame.length,pos+8);header.writeUInt32LE(offset,pos+12);
    offset+=frame.length;
  }
  fs.writeFileSync(path.join(base,'build/pannest.ico'),Buffer.concat([header,...frames]));
  win.destroy();app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
