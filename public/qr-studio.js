'use strict';
const $=id=>document.getElementById(id);
let scanner=null, scanning=false, currentPng='';
const textEl=$('qrText'), canvas=$('previewQr'), ctx=canvas.getContext('2d');
function status(message,kind=''){const el=$('printStatus');el.textContent=message;el.className='print-status '+kind;}
function escText(s){return String(s??'');}
async function renderQr(){
 const value=textEl.value;
 $('paperText').textContent=value||'Nội dung QR';
 $('paperCaption').textContent=$('caption').value;
 ctx.clearRect(0,0,canvas.width,canvas.height);
 if(!value){ctx.fillStyle='#f4f4f4';ctx.fillRect(0,0,canvas.width,canvas.height);currentPng='';return;}
 const size=Number($('qrSize').value)||360;
 canvas.width=size;canvas.height=size;
 await QRCode.toCanvas(canvas,value,{width:size,margin:2,errorCorrectionLevel:'M',color:{dark:'#000000',light:'#ffffff'}});
 // The printable image is a true A6 page raster at 203 DPI (839 x 1183 px).
 const page=document.createElement('canvas');page.width=839;page.height=1183;
 const p=page.getContext('2d');p.fillStyle='#fff';p.fillRect(0,0,page.width,page.height);
 const caption=$('caption').value.trim();
 p.fillStyle='#000';p.textAlign='center';p.textBaseline='middle';
 let y=115;
 if(caption){p.font='bold 42px Arial';p.fillText(caption.slice(0,80),419,85,730);y=155;}
 const qrSize=Math.min(690,Number($('qrSize').value)*1.65);
 p.imageSmoothingEnabled=false;p.drawImage(canvas,(839-qrSize)/2,y,qrSize,qrSize);
 p.font='bold 34px Arial';
 const lines=value.match(/.{1,34}/g)||[value];
 const maxLines=Math.min(lines.length,5);
 let ty=y+qrSize+65;
 for(let i=0;i<maxLines;i++){p.fillText(lines[i],419,ty,740);ty+=43;}
 p.fillStyle='#777';p.font='18px Arial';p.fillText('QR STUDIO',419,1135);
 currentPng=page.toDataURL('image/png').split(',')[1];
 status('QR đã được tạo. Sẵn sàng in.');
}
let renderTimer;
function scheduleRender(){clearTimeout(renderTimer);renderTimer=setTimeout(()=>renderQr().catch(e=>status(e.message,'bad')),100);}
textEl.addEventListener('input',scheduleRender);
$('caption').addEventListener('input',scheduleRender);
$('qrSize').addEventListener('change',scheduleRender);
$('clearText').addEventListener('click',()=>{textEl.value='';scheduleRender();});
async function stopScanner(){if(scanner&&scanning){try{await scanner.stop();}catch(_){}scanning=false;}$('reader').classList.add('hidden');}
async function onScan(decoded){textEl.value=decoded;await renderQr();$('scanStatus').textContent='Đã đọc QR thành công. Nội dung đã đưa vào ô chỉnh sửa.';await stopScanner();}
$('startScan').addEventListener('click',async()=>{
 if(!window.Html5Qrcode){$('scanStatus').textContent='Không tải được thư viện quét QR. Kiểm tra Internet.';return;}
 $('reader').classList.remove('hidden');$('scanStatus').textContent='Đang yêu cầu quyền camera…';
 try{scanner=new Html5Qrcode('reader');await scanner.start({facingMode:'environment'},{fps:12,qrbox:{width:230,height:230}},onScan,()=>{});scanning=true;$('scanStatus').textContent='Đưa mã QR vào khung camera.';}
 catch(e){$('scanStatus').textContent='Không mở được camera: '+e;}
});
$('imageFile').addEventListener('change',async e=>{
 const file=e.target.files?.[0];if(!file)return;
 $('reader').classList.remove('hidden');
 try{const q=new Html5Qrcode('reader');const decoded=await q.scanFile(file,true);textEl.value=decoded;await renderQr();$('scanStatus').textContent='Đã đọc QR từ ảnh.';}
 catch(err){$('scanStatus').textContent='Không tìm thấy QR trong ảnh: '+err;}
 e.target.value='';
 $('reader').classList.add('hidden');
});
async function updateStatus(){
 try{const r=await fetch('/api/print/status',{cache:'no-store'});const d=await r.json();const on=r.ok&&d.connected;$('printerState').textContent=on?'Máy tính đã kết nối':'Máy tính ngoại tuyến';$('printerState').className='state '+(on?'on':'off');}
 catch(_){$('printerState').textContent='Không kiểm tra được máy in';$('printerState').className='state off';}
}
async function printNow(){
 if(!textEl.value.trim()){status('Hãy quét hoặc nhập nội dung QR trước khi in.','bad');return;}
 if(!currentPng)await renderQr();
 const btn=$('printBtn');btn.disabled=true;btn.textContent='ĐANG GỬI LỆNH…';status('Đang gửi lệnh in đến máy tính…');
 try{
  let pin=sessionStorage.getItem('qr_print_pin')||'';
  if(!pin){pin=prompt('Nhập mã PIN in của cửa hàng:')||'';if(!pin)throw new Error('Đã hủy yêu cầu in.');}
  const response=await fetch('/api/qr-print',{method:'POST',headers:{'content-type':'application/json','x-print-pin':pin},body:JSON.stringify({imageBase64:currentPng,copies:Math.max(1,Math.min(20,Number($('copies').value)||1)),jobName:'QR-A6'})});
  const data=await response.json().catch(()=>({}));
  if(response.status===401){sessionStorage.removeItem('qr_print_pin');throw new Error('PIN không đúng. Hãy kiểm tra mã PIN in.');}
  if(!response.ok||!data.ok)throw new Error(data.error||'Không gửi được lệnh in.');
  sessionStorage.setItem('qr_print_pin',pin);status('Windows đã tiếp nhận lệnh in. '+(data.printerName||''),'good');
 }catch(e){status(e.message,'bad');}
 finally{btn.disabled=false;btn.textContent='▣ IN NGAY';updateStatus();}
}
$('printBtn').addEventListener('click',printNow);
renderQr();updateStatus();setInterval(updateStatus,15000);