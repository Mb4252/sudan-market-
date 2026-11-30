const canvas = document.getElementById('videoCanvas');
const ctx = canvas.getContext('2d');
const avatarUpload = document.getElementById('avatarUpload');
const voiceSelect = document.getElementById('voiceSelect');
const rateInput = document.getElementById('rateInput');
const rateVal = document.getElementById('rateVal');
const bgColorInput = document.getElementById('bgColorInput');
const scriptInput = document.getElementById('scriptInput');
const charCount = document.getElementById('charCount');
const subtitlesToggle = document.getElementById('subtitlesToggle');
const previewBtn = document.getElementById('previewBtn');
const stopBtn = document.getElementById('stopBtn');
const exportBtn = document.getElementById('exportBtn');
const statusText = document.getElementById('statusText');

let avatarImg = null;
let isPlaying = false;
let currentSubtitle = '';
let speechPulse = 0;
let animFrameId = null;
let mediaRecorder = null;
let recordedChunks = [];

// تسجيل Service Worker
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// تحميل الأصوات المتاحة في المتصفح
function loadVoices() {
  const voices = speechSynthesis.getVoices();
  voiceSelect.innerHTML = '';
  voices.forEach((voice, index) => {
    const option = document.createElement('option');
    option.value = index;
    option.textContent = `${voice.name} (${voice.lang})`;
    if (voice.lang.startsWith('ar')) option.selected = true;
    voiceSelect.appendChild(option);
  });
}

speechSynthesis.onvoiceschanged = loadVoices;
loadVoices();

// تحديث عداد الأحرف
function updateCounter() {
  charCount.textContent = scriptInput.value.length;
}
scriptInput.addEventListener('input', updateCounter);
updateCounter();

rateInput.addEventListener('input', () => {
  rateVal.textContent = rateInput.value;
});

// تحميل صورة الأفاتار
avatarUpload.addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (event) => {
    const img = new Image();
    img.onload = () => {
      avatarImg = img;
      drawFrame();
    };
    img.src = event.target.result;
  };
  reader.readAsDataURL(file);
});

// رسم الإطار على Canvas
function drawFrame() {
  const w = canvas.width;
  const h = canvas.height;

  // الخلفية
  ctx.fillStyle = bgColorInput.value;
  ctx.fillRect(0, 0, w, h);

  // حركة تنفس/نبض بسيطة أثناء الكلام
  const scale = isPlaying ? 1 + Math.sin(speechPulse) * 0.015 : 1;
  const boxW = 560 * scale;
  const boxH = 560 * scale;
  const x = (w - boxW) / 2;
  const y = 220 - (boxH - 560) / 2;

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, boxW, boxH, 32);
  ctx.clip();

  if (avatarImg) {
    ctx.drawImage(avatarImg, x, y, boxW, boxH);
  } else {
    ctx.fillStyle = '#312e81';
    ctx.fillRect(x, y, boxW, boxH);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 34px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('ارفع صورة الأفاتار', w / 2, y + boxH / 2);
  }
  ctx.restore();

  // شريط موجات صوتية متحرك أسفل الصورة أثناء الكلام
  if (isPlaying) {
    ctx.fillStyle = '#a78bfa';
    for (let i = -4; i <= 4; i++) {
      const barH = 16 + Math.abs(Math.sin(speechPulse + i)) * 38;
      ctx.fillRect(w / 2 + i * 24 - 6, 840 - barH / 2, 12, barH);
    }
  }

  // الترجمة (Subtitles)
  if (subtitlesToggle.checked && currentSubtitle) {
    drawSubtitles(currentSubtitle);
  }
}

function drawSubtitles(text) {
  const w = canvas.width;
  const maxWidth = w - 80;
  ctx.font = 'bold 34px sans-serif';
  ctx.textAlign = 'center';

  const words = text.split(' ');
  const lines = [];
  let line = '';

  words.forEach((word) => {
    const testLine = line + word + ' ';
    if (ctx.measureText(testLine).width > maxWidth && line !== '') {
      lines.push(line.trim());
      line = word + ' ';
    } else {
      line = testLine;
    }
  });
  lines.push(line.trim());

  const startY = 980;
  const lineHeight = 48;
  const boxHeight = lines.length * lineHeight + 30;

  ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
  ctx.beginPath();
  ctx.roundRect(40, startY - 38, w - 80, boxHeight, 16);
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  lines.forEach((l, idx) => {
    ctx.fillText(l, w / 2, startY + idx * lineHeight);
  });
}

function renderLoop() {
  if (isPlaying) {
    speechPulse += 0.25;
  }
  drawFrame();
  animFrameId = requestAnimationFrame(renderLoop);
}

// تقسيم النص إلى جمل قصيرة للترجمة والقراءة المتزامنة
function splitSentences(text) {
  return text
    .split(/(?<=[.!؟،\n])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function startPlayback(recordVideo = false) {
  const text = scriptInput.value.trim();
  if (!text) {
    statusText.textContent = 'اكتب نصاً أولاً.';
    return;
  }

  stopPlayback();
  const sentences = splitSentences(text);
  const voices = speechSynthesis.getVoices();
  const selectedVoice = voices[voiceSelect.value] || null;

  isPlaying = true;
  previewBtn.disabled = true;
  exportBtn.disabled = true;
  stopBtn.disabled = false;
  statusText.textContent = recordVideo ? 'جاري التوليد والتسجيل...' : 'جاري المعاينة...';

  if (recordVideo) {
    recordedChunks = [];
    const stream = canvas.captureStream(30);
    mediaRecorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordedChunks.push(e.data);
    };
    mediaRecorder.onstop = () => {
      const blob = new Blob(recordedChunks, { type: 'video/webm' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'ai-avatar-video.webm';
      a.click();
      URL.revokeObjectURL(url);
      statusText.textContent = 'تم حفظ الفيديو بنجاح!';
    };
    mediaRecorder.start();
  }

  let index = 0;

  function speakNext() {
    if (!isPlaying || index >= sentences.length) {
      finishPlayback(recordVideo);
      return;
    }

    currentSubtitle = sentences[index];
    const utterance = new SpeechSynthesisUtterance(currentSubtitle);
    if (selectedVoice) utterance.voice = selectedVoice;
    utterance.rate = parseFloat(rateInput.value);

    utterance.onend = () => {
      index++;
      speakNext();
    };
    utterance.onerror = () => {
      index++;
      speakNext();
    };

    speechSynthesis.speak(utterance);
  }

  speakNext();
}

function finishPlayback(wasRecording) {
  isPlaying = false;
  currentSubtitle = '';
  previewBtn.disabled = false;
  exportBtn.disabled = false;
  stopBtn.disabled = true;
  if (wasRecording && mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  } else {
    statusText.textContent = 'انتهت المعاينة.';
  }
}

function stopPlayback() {
  speechSynthesis.cancel();
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
  isPlaying = false;
  currentSubtitle = '';
  previewBtn.disabled = false;
  exportBtn.disabled = false;
  stopBtn.disabled = true;
  statusText.textContent = 'تم الإيقاف.';
}

previewBtn.addEventListener('click', () => startPlayback(false));
exportBtn.addEventListener('click', () => startPlayback(true));
stopBtn.addEventListener('click', stopPlayback);
bgColorInput.addEventListener('input', drawFrame);
subtitlesToggle.addEventListener('change', drawFrame);

renderLoop();
