import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { VeloxIcon } from './VeloxIcon';
import type { VeloxIconType } from './VeloxIcon';

const Icon = ({ icon, className }: { icon: VeloxIconType; className?: string }) => (
  <VeloxIcon icon={icon} className={className} />
);

type Mode = 'camera' | 'manual' | 'result';
type Phase = 'idle' | 'measuring' | 'done';

interface PulseScannerModalProps {
  onClose: () => void;
}

const DISCLAIMER =
  'تنبيه: هذه الأداة مخصصة للأغراض التجريبية والعافية العامة وليست جهازاً طبياً معتمداً. لا تعتمد عليها في التشخيص أو اتخاذ قرارات طبية.';

function classifyBpm(bpm: number): { label: string; color: string } {
  if (bpm < 45) return { label: 'بطيء جداً', color: 'text-amber-500 dark:text-amber-400' };
  if (bpm < 60) return { label: 'بطيء', color: 'text-amber-400 dark:text-amber-300' };
  if (bpm <= 100) return { label: 'طبيعي', color: 'text-emerald-500 dark:text-emerald-400' };
  if (bpm <= 120) return { label: 'مرتفع قليلاً', color: 'text-amber-400 dark:text-amber-300' };
  return { label: 'سريع', color: 'text-red-500 dark:text-red-400' };
}

// Moving-average filter over a sliding window.
function movingAverage(samples: number[], window: number): number {
  if (samples.length === 0) return 0;
  const start = Math.max(0, samples.length - window);
  let sum = 0;
  for (let i = start; i < samples.length; i++) sum += samples[i];
  return sum / (samples.length - start);
}

// Peak detection: returns indices of local maxima separated by at least minGapMs.
function detectPeaks(values: number[], timestamps: number[], minGapMs: number): number[] {
  const peaks: number[] = [];
  let lastPeakTime = -Infinity;
  for (let i = 1; i < values.length - 1; i++) {
    if (values[i] >= values[i - 1] && values[i] > values[i + 1]) {
      const t = timestamps[i];
      if (t - lastPeakTime >= minGapMs) {
        peaks.push(i);
        lastPeakTime = t;
      }
    }
  }
  return peaks;
}

export function PulseScannerModal({ onClose }: PulseScannerModalProps) {
  const [mode, setMode] = useState<Mode>('camera');
  const [phase, setPhase] = useState<Phase>('idle');
  const [bpm, setBpm] = useState<number | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [fingerCovered, setFingerCovered] = useState(false);
  const [error, setError] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const torchRef = useRef<boolean>(false);

  // Manual mode state
  const tapsRef = useRef<number[]>([]);
  const [manualWave, setManualWave] = useState<number[]>([]);
  const manualStartRef = useRef<number | null>(null);
  const manualTimerRef = useRef<number | null>(null);

  const stopCamera = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    // Turn torch off if it was enabled.
    if (torchRef.current) {
      try {
        const track = streamRef?.current?.getVideoTracks()[0];
        // track is already stopped above; best-effort torch disable before stop.
      } catch {}
      torchRef.current = false;
    }
    setPhase('idle');
    setSecondsLeft(0);
    setFingerCovered(false);
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, [stopCamera]);

  // ---------- Camera PPG mode ----------

  const startCameraMeasure = useCallback(async () => {
    setError('');
    setPhase('measuring');
    setSecondsLeft(20);
    setBpm(null);
    setFingerCovered(false);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 128 },
          height: { ideal: 128 },
          frameRate: { ideal: 30 },
        },
      });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) throw new Error('عنصر الفيديو غير متوفر');
      video.srcObject = stream;
      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('تعذّر تحميل مباشرة الكاميرا'));
      });
      await video.play();

      // Try to enable the flash/torch safely; never crash if unsupported.
      try {
        const track = stream.getVideoTracks()[0];
        if ('applyConstraints' in track) {
          await (track as MediaStreamTrack).applyConstraints({ advanced: [{ torch: true } as any] });
          torchRef.current = true;
        }
      } catch {
        torchRef.current = false; // Flash unsupported — continue without it.
      }

      const canvas = canvasRef.current;
      if (!canvas) throw new Error('لوحة الرسم غير متوفرة');
      canvas.width = 32;
      canvas.height = 32;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('تعذّر الوصول لوحة الرسم');

      const waveCanvas = waveCanvasRef.current;
      if (!waveCanvas) throw new Error('لوحة الموجة غير متوفرة');
      waveCanvas.width = 260;
      waveCanvas.height = 100;
      const waveCtx = waveCanvas.getContext('2d');

      const samples: number[] = [];
      const times: number[] = [];
      const wave: number[] = [];
      const startTime = Date.now();
      let lastDraw = 0;

      const countdown = setInterval(() => {
        const remaining = 20 - Math.floor((Date.now() - startTime) / 1000);
        setSecondsLeft(Math.max(0, remaining));
        if (remaining <= 0) {
          window.clearInterval(countdown);
          finalize();
        }
      }, 200);

      const tick = () => {
        const now = Date.now();
        if (ctx) {
          ctx.drawImage(video, 0, 0, 32, 32);
          try {
            const img = ctx.getImageData(0, 0, 32, 32);
            const data = img.data;
            let rSum = 0, gSum = 0, bSum = 0, count = 0;
            for (let i = 0; i < data.length; i += 4) {
              rSum += data[i];
              gSum += data[i + 1];
              bSum += data[i + 2];
              count++;
            }
            const r = rSum / count;
            const g = gSum / count;
            const b = bSum / count;
            const brightness = (r + g + b) / 3;
            const covered = brightness < 40; // finger not covering lens → too dark
            setFingerCovered(!covered);

            if (covered) {
              // Red signal: R high relative to G and B.
              const redSignal = r > 140 && r > g * 1.4 && r > b * 1.4 ? r - (g + b) / 2 : 0;
              samples.push(redSignal);
              times.push(now - startTime);
              if (samples.length > 400) {
                samples.shift();
                times.shift();
              }
            }

            // Live waveform.
            wave.push(covered ? Math.min(200, Math.max(0, r - 100)) : 0);
            if (wave.length > 260) wave.shift();
            if (waveCtx && now - lastDraw > 80) {
              lastDraw = now;
              waveCtx.clearRect(0, 0, 260, 100);
              waveCtx.strokeStyle = '#ef4444';
              waveCtx.lineWidth = 2;
              waveCtx.beginPath();
              for (let i = 0; i < wave.length; i++) {
                const y = 50 - (wave[i] / 200) * 40;
                if (i === 0) waveCtx.moveTo(i, y);
                else waveCtx.lineTo(i, y);
              }
              waveCtx.stroke();
            }
          } catch {
            // Canvas may be tainted on some browsers — keep measuring without drawing.
          }
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);

      const finalize = () => {
        stopCamera();
        const peaks = detectPeaks(samples, times, 300);
        if (peaks.length < 2) {
          setPhase('done');
          setBpm(null);
          setError('لم يتم اكتشاف نبضات كافية. تأكد من تغطية العدسة بإصبعك وحاول مرة أخرى.');
          return;
        }
        // Filter to BPM range 45–190 (period 315–1333 ms).
        const intervals: number[] = [];
        for (let i = 1; i < peaks.length; i++) {
          const gap = times[peaks[i]] - times[peaks[i - 1]];
          if (gap >= 315 && gap <= 1333) intervals.push(gap);
        }
        if (intervals.length < 1) {
          setPhase('done');
          setBpm(null);
          setError('تم اكتشاف النبضات لكنها خارج النطاق الطبيعي (45–190 نبضة/دقيقة).');
          return;
        }
        const avgInterval =
          intervals.reduce((a, c) => a + c, 0) / intervals.length;
        const calculatedBpm = Math.round(60000 / avgInterval);
        setBpm(calculatedBpm);
        setPhase('done');
      };

      await new Promise<void>((resolve) => {
        // Wait up to 22s then finalize.
        const id = setTimeout(() => {
          finalize();
          resolve();
        }, 22_000);
        timerRef.current = id as unknown as number;
      });
    } catch (err) {
      stopCamera();
      setPhase('done');
      setError(
        err instanceof Error ? `تعذّر الوصول للكاميرا: ${err.message}` : 'تعذّر الوصول للكاميرا.',
      );
    }
  }, []);

  // ---------- Manual touch mode ----------

  const startManualMeasure = useCallback(() => {
    setError('');
    setPhase('measuring');
    setSecondsLeft(15);
    setBpm(null);
    tapsRef.current = [];
    setManualWave([]);
    manualStartRef.current = Date.now();

    const start = Date.now();
    const countdown = setInterval(() => {
      const remaining = 15 - Math.floor((Date.now() - start) / 1000);
      setSecondsLeft(Math.max(0, remaining));
      if (remaining <= 0) {
        window.clearInterval(countdown);
        finishManual();
      }
    }, 200);
    manualTimerRef.current = countdown as unknown as number;
  }, []);

  const handleHeartTap = useCallback(() => {
    if (phase !== 'measuring') return;
    const now = Date.now();
    tapsRef.current.push(now);
    manualWave.push(150);
    if (manualWave.length > 260) manualWave.shift();
    setManualWave([...manualWave]);
    if (tapsRef.current.length >= 8) {
      if (manualTimerRef.current !== null) {
        window.clearInterval(manualTimerRef.current);
        manualTimerRef.current = null;
      }
      finishManual();
    }
  }, [phase]);

  const finishManual = useCallback(() => {
    setPhase('done');
    const taps = tapsRef.current;
    if (taps.length < 2) {
      setBpm(null);
      setError('لم يتم تسجيل نبضات كافية. انقر على القلب مع كل نبضة تشعر بها.');
      return;
    }
    const intervals: number[] = [];
    for (let i = 1; i < taps.length; i++) {
      intervals.push(taps[i] - taps[i - 1]);
    }
    const avg = intervals.reduce((a, c) => a + c, 0) / intervals.length;
    setBpm(Math.round(60000 / avg));
  }, []);

  const resetMeasurement = useCallback(() => {
    stopCamera();
    if (manualTimerRef.current !== null) {
      window.clearInterval(manualTimerRef.current);
      manualTimerRef.current = null;
    }
    tapsRef.current = [];
    setManualWave([]);
    manualStartRef.current = null;
    setPhase('idle');
    setBpm(null);
    setSecondsLeft(0);
    setError('');
    setFingerCovered(false);
  }, [stopCamera]);

  const analyzeWithAI = useCallback(() => {
    if (bpm == null) return;
    const { label } = classifyBpm(bpm);
    const text = `قراءة مقياس النبض: ${bpm} نبضة في الدقيقة، وتصنيف الحالة: ${label}. يرجى تحليل هذه القراءة وتقديم ملاحظات عامة حول العافية (ليست تشخيصاً طبياً).`;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setError('تم نسخ القراءة إلى الحافظة. افتح المحادثة مع Velox AI والصق القراءة للتحليل.');
      })
      .catch(() => {
        setError(`القراءة: ${bpm} نبضة/دقيقة (${label}). انسخها يدوياً إلى محادثة Velox AI للتحليل.`);
      });
  }, [bpm]);

  const isMeasuring = phase === 'measuring';

  // Redraw manual waveform when samples change.
  useEffect(() => {
    if (mode !== 'manual' || phase !== 'measuring') return;
    const canvas = waveCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || manualWave.length === 0) return;
    ctx.clearRect(0, 0, 260, 100);
    const max = Math.max(...manualWave, 1);
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 2;
    ctx.beginPath();
    const step = 260 / Math.max(manualWave.length - 1, 1);
    for (let i = 0; i < manualWave.length; i++) {
      const y = 80 - (manualWave[i] / max) * 60;
      if (i === 0) ctx.moveTo(i * step, y);
      else ctx.lineTo(i * step, y);
    }
    ctx.stroke();
  }, [manualWave, mode, phase]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 md:p-6 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        dir="rtl"
        className="glass-card glass-modal-dark flex max-h-[92vh] w-full max-w-md flex-col rounded-[28px] shadow-2xl border border-white/10"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-5 py-3.5">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
            <Icon icon="heart" className="h-5 w-5 text-red-500" />
            مقياس نبض القلب الذكي
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon="x" className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* Mode tabs */}
          <div className="flex gap-1 rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)]/60 p-1">
            <button
              onClick={() => { if (!isMeasuring) setMode('camera'); }}
              className={`flex-1 rounded-lg py-2 text-xs font-medium transition-colors ${
                mode === 'camera'
                  ? 'bg-red-500/20 text-red-400 dark:text-red-300 border border-red-500/40'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
              }`}
            >
              📷 الكاميرا والفلاش
            </button>
            <button
              onClick={() => { if (!isMeasuring) setMode('manual'); }}
              className={`flex-1 rounded-lg py-2 text-xs font-medium transition-colors ${
                mode === 'manual'
                  ? 'bg-red-500/20 text-red-400 dark:text-red-300 border border-red-500/40'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
              }`}
            >
              👋 القياس باللمس
            </button>
          </div>

          {mode === 'camera' && !isMeasuring && (
            <div className="space-y-3">
              <div className="rounded-2xl border border-[var(--border-color)] bg-[var(--bg-elev)]/40 p-5 text-center">
                <Icon icon="camera" className="mx-auto h-10 w-10 text-[#38BDF8]" />
                <p className="mt-3 text-sm font-medium text-[var(--text-main)]">القياس بالكاميرا الخلفية والفلاش (PPG)</p>
                <p className="mt-1 text-xs text-[var(--text-dim)]">
                  غطِّ عدسة الكاميرا بإصبعك بلطف، وسيضيء الفلاش تلقائياً إن كان مدعوماً.
                </p>
              </div>
              <button
                onClick={startCameraMeasure}
                disabled={isMeasuring}
                className={`w-full rounded-xl py-3 font-semibold text-sm transition-colors disabled:opacity-50 ${
                  isMeasuring
                    ? 'bg-[var(--bg-elev-2)] text-[var(--text-muted)]'
                    : 'bg-gradient-to-r from-red-600 to-red-500 text-white shadow-[0_0_20px_rgba(239,68,68,0.5)] hover:from-red-500 hover:to-red-400'
                }`}
              >
                بدء القياس التلقائي (20 ثانية)
              </button>
            </div>
          )}

          {mode === 'manual' && !isMeasuring && (
            <div className="space-y-3">
              <div className="rounded-2xl border border-[var(--border-color)] bg-[var(--bg-elev)]/40 p-5 text-center">
                <Icon icon="heart" className="mx-auto h-10 w-10 text-red-500" />
                <p className="mt-3 text-sm font-medium text-[var(--text-main)]">القياس اليدوي باللمس</p>
                <p className="mt-1 text-xs text-[var(--text-dim)]">
                  انقر على القلب مع كل نبضة تشعر بها في معصمك أو رقبتك لمدة 15 ثانية.
                </p>
              </div>
              <div className="flex items-center justify-center">
                <button
                  onClick={startManualMeasure}
                  disabled={isMeasuring}
                  className={`relative flex items-center justify-center w-24 h-24 rounded-full transition-all disabled:opacity-50 ${
                    isMeasuring
                      ? 'bg-[var(--bg-elev-2)] border border-[var(--border-color)]/40'
                      : 'border-2 border-red-500/60 bg-red-500/10 text-red-400 shadow-[0_0_24px_rgba(239,68,68,0.35)] hover:bg-red-500/20 hover:shadow-[0_0_32px_rgba(239,68,68,0.5)]'
                  }`}
                >
                  <svg
                    className="absolute inset-0 w-full h-full fill-current"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3.05 1.29-4 2.6-0.95-1.31-2.24-2.6-4-2.6A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.04 3 5.5l7 7Z" />
                  </svg>
                  {isMeasuring && (
                    <span className="absolute -bottom-6 left-1/2 -translate-x-1/2 text-[10px] text-red-400 font-medium animate-pulse">
                      انقر مع النبضة
                    </span>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Active measurement UI */}
          {isMeasuring && mode === 'camera' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-[var(--text-main)]">الوقت المتبقي</span>
                <span className="text-2xl font-bold text-red-500">{secondsLeft}</span>
              </div>
              <div className="w-full bg-[var(--bg-elev-2)] rounded-xl border border-[var(--border-color)] overflow-hidden">
                <video
                  ref={videoRef}
                  className="w-full h-40 object-cover bg-black"
                  playsInline
                  autoPlay
                  muted
                />
              </div>
              <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                <span>
                  {fingerCovered ? 'الإصبع يغطي العدسة ✓' : 'غطِ العدسة بإصبعك'}
                </span>
                <span>
                  الفلاش: {torchRef.current ? 'مفعّل' : 'غير مدعوم'}
                </span>
              </div>
              <div className="h-20 w-full border border-[var(--border-color)] rounded-lg bg-black/40 relative">
                <canvas ref={waveCanvasRef} className="w-full h-full" />
              </div>
              <button
                onClick={resetMeasurement}
                className="w-full rounded-xl py-2 text-xs font-medium text-red-400 hover:bg-red-500/10"
              >
                إيقاف القياس
              </button>
            </div>
          )}

          {isMeasuring && mode === 'manual' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-[var(--text-main)]">الوقت المتبقي</span>
                <span className="text-2xl font-bold text-red-500">{secondsLeft}</span>
              </div>
              <div className="flex items-center justify-center">
                <motion.button
                  whileTap={{ scale: 0.92 }}
                  whileHover={{ scale: 1.05 }}
                  onClick={handleHeartTap}
                  className={`relative flex items-center justify-center w-32 h-32 rounded-full transition-all ${
                    tapsRef.current.length % 2 === 0
                      ? 'border-2 border-red-500/60 bg-red-500/10 text-red-400 shadow-[0_0_24px_rgba(239,68,68,0.35)]'
                      : 'border-2 border-red-400/50 bg-red-500/20 text-red-300 shadow-[0_0_18px_rgba(239,68,68,0.25)]'
                  }`}
                >
                  <svg
                    className="absolute inset-0 w-full h-full fill-current animate-pulse"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3.05 1.29-4 2.6-0.95-1.31-2.24-2.6-4-2.6A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.04 3 5.5l7 7Z" />
                  </svg>
                  <span className="absolute bottom-[-30px] left-1/2 -translate-x-1/2 text-[10px] text-[var(--text-muted)] font-medium">
                    النقرات: {tapsRef.current.length}
                  </span>
                </motion.button>
              </div>
              <div className="h-20 w-full border border-[var(--border-color)] rounded-lg bg-black/40 relative">
                <canvas ref={waveCanvasRef} className="w-full h-full" />
              </div>
              <p className="text-xs text-center text-[var(--text-dim)]">
                انقر مع كل نبضة تشعر بها — يتم الحساب تلقائياً بعد 8 نقرات أو نهاية الوقت.
              </p>
              <button
                onClick={resetMeasurement}
                className="w-full rounded-xl py-2 text-xs font-medium text-red-400 hover:bg-red-500/10"
              >
                إيقاف القياس
              </button>
            </div>
          )}

          {/* Result */}
          {phase === 'done' && bpm !== null && (
            <div className="space-y-3 text-center">
              <div className="flex items-center justify-center gap-2">
                <span className="text-5xl font-bold text-[var(--text-strong)]">{bpm}</span>
                <span className="text-sm font-semibold text-[#38BDF8]">BPM</span>
              </div>
              {(() => {
                const { label, color } = classifyBpm(bpm);
                return (
                  <span className={`inline-block px-3 py-1 rounded-full text-xs font-medium border ${color}`}>
                    {label}
                  </span>
                );
              })()}
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                تم الحساب من الفاصل الزمني المتوسط بين النبضات.
              </p>
              <div className="mt-3 flex gap-2">
                <button
                  onClick={() => { setPhase('idle'); setBpm(null); setError(''); }}
                  className="flex-1 rounded-xl py-2 text-xs font-medium text-[var(--text-muted)] hover:bg-[var(--bg-elev)]"
                >
                  إعادة القياس
                </button>
                <button
                  onClick={analyzeWithAI}
                  className="flex-1 rounded-xl py-2 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8]"
                >
                  تحليل النتيجة مع Velox AI
                </button>
              </div>
              {error && <p className="mt-2 text-xs text-red-500 dark:text-red-400">{error}</p>}
            </div>
          )}

          {phase === 'done' && bpm === null && error && (
            <div className="text-center space-y-2">
              <p className="text-xs text-red-500 dark:text-red-400">{error}</p>
              <button
                onClick={() => { setPhase('idle'); setError(''); }}
                className="rounded-xl py-2 text-xs font-medium text-[var(--text-muted)] hover:bg-[var(--bg-elev)]"
              >
                إعادة المحاولة
              </button>
            </div>
          )}

          {error && phase === 'idle' && (
            <p className="text-xs text-red-500 dark:text-red-400 text-center">{error}</p>
          )}
        </div>

        <div className="border-t border-[var(--border-color)] bg-[var(--bg-elev)]/30 p-4">
          <p className="text-[10px] leading-relaxed text-[var(--text-muted)] text-center italic">
            {DISCLAIMER}
          </p>
        </div>
      </div>
    </div>
  );
}
