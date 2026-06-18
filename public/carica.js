// carica.js — caricamento foto DOPO il pagamento (flusso pay-first).
const params=new URLSearchParams(location.search);
const orderId=params.get('order');
const token=params.get('t');
const out=document.getElementById('out');
const send=document.getElementById('send');
const input=document.getElementById('photos');
const MIN_PHOTOS=15;
const MAX_PHOTOS=20;
function show(){out.style.display='block';}
function msg(t){show();out.textContent=t;}

if(!orderId||!token){ msg('Link non valido. Apri la pagina dal link ricevuto dopo il pagamento.'); send.disabled=true; }

// Caricamento cumulativo dei selfie + contatore.
var selectedFiles=[];
var skippedForLimit=0;
input.addEventListener('change',function(e){
  skippedForLimit=0;
  for(var i=0;i<e.target.files.length;i++){var file=e.target.files[i];
    if(selectedFiles.some(function(x){return x.name===file.name&&x.size===file.size;})) continue;
    if(selectedFiles.length>=MAX_PHOTOS){ skippedForLimit++; continue; }
    selectedFiles.push(file);
  }
  updateCount();
});
function updateCount(){
  var n=selectedFiles.length, el=document.getElementById('photoCount');
  if(!n){el.textContent='';return;}
  var text=(n<MIN_PHOTOS?'⚠ ':'✓ ')+n+' foto selezionate';
  if(n<MIN_PHOTOS) text+=' — servono almeno '+MIN_PHOTOS;
  else if(n===MAX_PHOTOS) text+=' — numero massimo raggiunto';
  if(skippedForLimit) text+=' — '+skippedForLimit+' foto non aggiunte (massimo '+MAX_PHOTOS+')';
  el.textContent=text;
  el.style.color=n<MIN_PHOTOS?'#c8412c':'#19a07f';
}

// All'apertura aspettiamo la conferma del pagamento (il webhook di Stripe può
// tardare qualche secondo, soprattutto se il server "dormiva"). Finché non è
// 'paid' teniamo disabilitato l'invio e mostriamo "confermo pagamento…".
send.disabled=true;
(async function waitPaid(tries){
  if(!orderId||!token) return;
  tries=tries||0;
  try{
    const r=await fetch('/api/orders/'+orderId+'?t='+encodeURIComponent(token));
    if(r.status===403){msg('Link non valido o scaduto.');send.disabled=true;return;}
    const o=await r.json();
    if(['training','generating','completed'].indexOf(o.status)>=0){
      location.href='/grazie.html?order='+orderId+'&t='+encodeURIComponent(token); return;
    }
    if(o.status==='paid'){ send.disabled=false; msg('Pagamento confermato ✅ Ora carica le tue foto.'); return; }
    // ancora 'awaiting_payment': il pagamento non è ancora confermato
    if(tries<40){ msg('Confermo il pagamento… un attimo.'); setTimeout(function(){waitPaid(tries+1);},3000); }
    else { msg('Non riesco a confermare il pagamento. Se hai pagato, ricarica la pagina tra poco.'); }
  }catch(e){ if(tries<40) setTimeout(function(){waitPaid(tries+1);},3000); }
})();

send.addEventListener('click',async function(){
  if(!document.getElementById('consent').checked){msg('Devi accettare il consenso e i termini per continuare.');return;}
  if(selectedFiles.length<MIN_PHOTOS){msg('Carica 15 foto della stessa persona, varie per sfondo, luce, abbigliamento ed espressione.');return;}
  send.disabled=true; msg('Caricamento in corso…');
  const fd=new FormData();
  fd.append('consent','true');
  fd.append('subjectClass',document.getElementById('subjectClass').value);
  selectedFiles.forEach(function(file){fd.append('photos',file);});
  try{
    const r=await fetch('/api/orders/'+orderId+'/photos?t='+encodeURIComponent(token),{method:'POST',body:fd});
    const d=await r.json();
    if(r.ok&&d.ok){ location.href='/grazie.html?order='+orderId+'&t='+encodeURIComponent(token); return; }
    msg('Ops: '+(d.error||r.status)); send.disabled=false;
  }catch(err){ msg('Errore di rete: '+err.message+'. Riprova.'); send.disabled=false; }
});
