'use strict';
const $=id=>document.getElementById(id);
const textEl=$('qrText');
let scanner=null, scanning=false;
function setStatus(message,kind=''){const el=$('status');el.textContent=message;el.className='status '+kind;}
async function makePrintImage(){
 const value=textEl.value;
 if(!value.trim())throw new Error('Hãy quét QR hoặc nhập nội dung trước khi in.');
 const qr=document.createElement('canvas');
 await QRCode.toCanvas(qr,value,{width:720,margin:3,errorCorrectionLevel:'M',color:{dark:'#000000',light:'#ffffff'}});
 // A6 portrait, 203 DPI. QR is centered on a clean white page.
 const page=document.createElement('canvas');page.width=839;page.height=1183;
 const ctx=page.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,page.width,page.height);
 const side=700;ctx.imageSmoothingEnabled=false;ctx.drawImage(qr,(839-side)/2,(1183-side)/2,side,side);
 return page.toDataURL('image/png').split(',')[1];
}
async function stopScanner(){
 if(scanner&&scanning){
  try{await scanner.stop();}catch(_){}
  try{await scanner.clear();}catch(_){}
 }
 scanner=null;scanning=false;
 $('reader').classList.add('hidden');
 $('startScan').innerHTML='<span aria-hidden="true">⌗</span> Quét QR';
}
async function onScan(decoded){
 textEl.value=decoded;
 setStatus('Đã quét QR. Bạn có thể chỉnh sửa nội dung.');
 await stopScanner();
}
$('startScan').addEventListener('click',async()=>{
 if(scanning){await stopScanner();return;}
 if(!window.Html5Qrcode){setStatus('Không tải được chức năng quét QR.');return;}
 $('reader').classList.remove('hidden');
 setStatus('Đang mở camera…');
 try{
  scanner=new Html5Qrcode('reader');
  await scanner.start({facingMode:'environment'},{fps:12,qrbox:{width:230,height:230}},onScan,()=>{});
  scanning=true;
  $('startScan').innerHTML='<span aria-hidden="true">×</span> Dừng quét';
  setStatus('Đưa mã QR vào khung camera.');
 }catch(error){
  try{if(scanner)await scanner.clear();}catch(_){}
  scanner=null;scanning=false;$('reader').classList.add('hidden');
  setStatus('Không mở được camera: '+error);
 }
});
async function printNow(){
 const btn=$('printBtn');btn.disabled=true;btn.textContent='Đang in…';
 try{
  if(!window.QRCode)throw new Error('Không tải được thư viện tạo QR. Hãy tải lại trang.');
  const imageBase64=await makePrintImage();
  let pin=sessionStorage.getItem('qr_print_pin')||'';
  if(!pin){pin=prompt('Nhập mã PIN in:')||'';if(!pin)throw new Error('Đã hủy lệnh in.');}
  const response=await fetch('/api/qr-print',{
   method:'POST',
   headers:{'content-type':'application/json','x-print-pin':pin},
   body:JSON.stringify({imageBase64,copies:1,jobName:'inviettelpost-A6'})
  });
  const data=await response.json().catch(()=>({}));
  if(response.status===401){sessionStorage.removeItem('qr_print_pin');throw new Error('PIN không đúng.');}
  if(!response.ok||!data.ok)throw new Error(data.error||'Không gửi được lệnh in.');
  sessionStorage.setItem('qr_print_pin',pin);
  setStatus('Đã gửi lệnh in.');
 }catch(error){setStatus(error.message);}
 finally{btn.disabled=false;btn.textContent='In';}
}
$('printBtn').addEventListener('click',printNow);