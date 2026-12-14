import React, { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';

const choices = [{ code: 'hi', label: 'Hindi' }, { code: 'es', label: 'Spanish' }, { code: 'fr', label: 'French' }, { code: 'de', label: 'German' }, { code: 'ja', label: 'Japanese' }];
const steps = [
  { label: 'Extracting Audio', when: 'transcribing', cutoff: 18 },
  { label: 'Gemini Translation', when: 'transcribing', cutoff: 30 },
  { label: 'Generating Dubbed Voices', when: 'generating_audio', cutoff: 85 },
  { label: 'HLS Packaging', when: 'packaging_hls', cutoff: 100 },
  { label: 'Ready', when: 'ready', cutoff: 101 }
];
const api = async (url, options) => { const response = await fetch(url, options); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Request failed'); return data; };
const clock = seconds => { if (!Number.isFinite(seconds)) return '0:00'; const s = Math.floor(seconds); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function Player({ job }) {
  const video = useRef(null);
  const hls = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [language, setLanguage] = useState('en');
  const [captions, setCaptions] = useState(false);
  const [tracks, setTracks] = useState([]);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = video.current;
    const url = job.masterUrl;
    setError(''); setLanguage('en'); setTracks([]); setCaptions(false); setPlaying(false); setTime(0);
    if (Hls.isSupported()) {
      const instance = new Hls({ enableWorker: true });
      hls.current = instance;
      instance.attachMedia(element);
      instance.on(Hls.Events.MEDIA_ATTACHED, () => instance.loadSource(url));
      const syncTracks = () => setTracks(instance.audioTracks.map((track, index) => ({ index, code: track.lang || track.name, label: job.tracks.find(t => t.code === (track.lang || track.name))?.label || track.name })));
      instance.on(Hls.Events.MANIFEST_PARSED, syncTracks);
      instance.on(Hls.Events.AUDIO_TRACKS_UPDATED, syncTracks);
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) { setError(`Playback error: ${data.details}`); if (data.type === Hls.ErrorTypes.MEDIA_ERROR) instance.recoverMediaError(); }
      });
      return () => { instance.destroy(); hls.current = null; element.removeAttribute('src'); element.load(); };
    }
    if (element.canPlayType('application/vnd.apple.mpegurl')) {
      element.src = url;
      setTracks(job.tracks.map((track, index) => ({ ...track, index })));
      return () => { element.removeAttribute('src'); element.load(); };
    }
    setError('This browser does not support HLS playback.');
  }, [job.videoId]);

  useEffect(() => {
    const element = video.current;
    for (const track of element.textTracks) track.mode = 'disabled';
    if (captions) {
      const index = job.tracks.findIndex(t => t.code === language);
      if (element.textTracks[index]) element.textTracks[index].mode = 'showing';
    }
  }, [captions, language, job.videoId]);

  function switchLanguage(code) {
    if (code === language) return;
    const selected = tracks.find(t => t.code === code);
    if (hls.current && selected) {
      hls.current.audioTrack = selected.index;
      // A tiny seek encourages an immediate forward-buffer flush while preserving the video position.
      const element = video.current;
      if (Number.isFinite(element.duration) && element.currentTime < element.duration - 0.02) element.currentTime += 0.01;
    } else if (video.current?.audioTracks) {
      for (const track of video.current.audioTracks) track.enabled = track.language === code;
    }
    setLanguage(code);
  }

  return <div className="overflow-hidden rounded-3xl border border-white/10 bg-[#101522] shadow-2xl shadow-black/30">
    <div className="relative aspect-video bg-black"><video ref={video} className="h-full w-full" playsInline onTimeUpdate={e => setTime(e.currentTarget.currentTime)} onDurationChange={e => setDuration(e.currentTarget.duration)} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onError={() => setError('The video could not be played.')}>
      {job.tracks.map(t => <track key={t.code} kind="subtitles" srcLang={t.code} label={t.label} src={`/streams/${job.videoId}/sub_${t.code}.vtt`} />)}
    </video></div>
    <div className="space-y-4 p-5">
      <div className="flex items-center gap-3"><span className="w-11 text-xs text-slate-400">{clock(time)}</span><input aria-label="Seek" className="h-1 flex-1" type="range" min="0" max={duration || 0} value={Math.min(time, duration || 0)} step="0.1" onChange={e => { video.current.currentTime = Number(e.target.value); setTime(Number(e.target.value)); }} /><span className="w-11 text-right text-xs text-slate-400">{clock(duration)}</span></div>
      <div className="flex flex-wrap items-center gap-3"><button className="rounded-xl bg-violet-500 px-5 py-2 font-semibold text-white hover:bg-violet-400" onClick={() => playing ? video.current.pause() : video.current.play().catch(() => {})}>{playing ? 'Pause' : 'Play'}</button>
        <label className="flex items-center gap-2 text-sm text-slate-300">Volume <input aria-label="Volume" className="w-20" type="range" min="0" max="1" step="0.01" value={volume} onChange={e => { const next = Number(e.target.value); video.current.volume = next; setVolume(next); }} /></label>
        <button aria-pressed={captions} className={`rounded-xl border px-3 py-2 text-sm ${captions ? 'border-violet-400 bg-violet-400/15 text-violet-200' : 'border-white/15 text-slate-300'}`} onClick={() => setCaptions(!captions)}>CC {captions ? 'On' : 'Off'}</button>
        <label className="ml-auto flex items-center gap-2 text-sm"><span className="text-slate-400">Audio</span><select aria-label="Audio language" disabled={!tracks.length} className="rounded-xl border border-violet-400/50 bg-[#20263a] px-4 py-2 font-semibold text-white disabled:opacity-50" value={language} onChange={e => switchLanguage(e.target.value)}>{job.tracks.map(t => <option key={t.code} value={t.code}>{t.label}</option>)}</select></label>
      </div>
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      {tracks.length > 0 && <p className="text-xs text-slate-500">{tracks.length} audio tracks loaded · switching keeps the current video position</p>}
    </div>
  </div>;
}

export default function App() {
  const [jobs, setJobs] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [file, setFile] = useState(null);
  const [targets, setTargets] = useState(['hi', 'es']);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const picker = useRef(null);
  const active = jobs.find(j => j.videoId === activeId);

  useEffect(() => {
    let alive = true;
    const refresh = async () => { try { const result = await api('/api/videos'); if (alive) { setJobs(result); setActiveId(current => current || result[0]?.videoId || null); } } catch (e) { if (alive) setError(e.message); } };
    refresh(); const timer = setInterval(refresh, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  async function submit(event) {
    event.preventDefault(); setError('');
    if (!file || !targets.length) { setError('Choose an MP4 and at least one dubbing language.'); return; }
    const form = new FormData(); form.append('video', file); form.append('languages', JSON.stringify(targets));
    setUploading(true);
    try { const result = await api('/api/videos/upload', { method: 'POST', body: form }); setActiveId(result.videoId); setFile(null); if (picker.current) picker.current.value = ''; const list = await api('/api/videos'); setJobs(list); }
    catch (e) { setError(e.message); } finally { setUploading(false); }
  }

  async function retry() {
    if (!active) return;
    setError('');
    try {
      await api(`/api/videos/${active.videoId}/retry`, { method: 'POST' });
      setJobs(await api('/api/videos'));
    } catch (e) { setError(e.message); }
  }

  function chooseFile(candidate) { if (!candidate) return; if (!candidate.name.toLowerCase().endsWith('.mp4')) { setError('Please choose an .mp4 video.'); return; } setError(''); setFile(candidate); }
  function toggle(code) { setTargets(current => current.includes(code) ? current.filter(x => x !== code) : [...current, code]); }
  const stage = active?.status === 'error' ? -1 : active?.status === 'ready' ? 4 : active?.status === 'packaging_hls' ? 3 : active?.status === 'generating_audio' ? 2 : active?.progress >= 18 ? 1 : 0;

  return <div className="min-h-screen bg-[radial-gradient(ellipse_at_top_left,#211a3a_0%,#0b0e18_40%,#080b13_100%)]"><div className="mx-auto max-w-7xl px-5 py-10 md:px-8">
    <header className="mb-10 flex flex-wrap items-center justify-between gap-4"><div><div className="mb-2 inline-flex items-center gap-2 rounded-full border border-violet-400/20 bg-violet-400/10 px-3 py-1 text-xs font-bold uppercase tracking-widest text-violet-300"><span className="h-2 w-2 rounded-full bg-violet-400"/> Local prototype</div><h1 className="text-4xl font-bold tracking-tight text-white md:text-5xl">Dub Studio<span className="text-violet-400">.</span></h1><p className="mt-2 text-slate-400">Translate once. Switch audio tracks while video keeps playing.</p></div><span className="rounded-full border border-white/10 bg-white/5 px-4 py-2 text-sm text-slate-300">Gemini + FFmpeg + HLS</span></header>
    <div className="grid gap-6 lg:grid-cols-[360px_1fr]"><aside className="space-y-6">
      <form onSubmit={submit} className="rounded-3xl border border-white/10 bg-[#111624]/90 p-6 shadow-xl"><h2 className="text-xl font-semibold">New dubbing job</h2><p className="mt-1 text-sm text-slate-400">Upload an English language MP4.</p>
        <div onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={e => { e.preventDefault(); setDragging(false); chooseFile(e.dataTransfer.files[0]); }} onClick={() => picker.current?.click()} className={`mt-5 flex min-h-36 cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed px-4 text-center transition ${dragging ? 'border-violet-400 bg-violet-400/10' : 'border-white/20 bg-white/3 hover:border-violet-400/60'}`}><span className="mb-2 text-3xl">↥</span><span className="max-w-full truncate text-sm font-medium">{file ? file.name : 'Drop MP4 here or click to browse'}</span><span className="mt-1 text-xs text-slate-500">Up to 500 MB</span><input ref={picker} className="hidden" type="file" accept="video/mp4,.mp4" onChange={e => chooseFile(e.target.files[0])} /></div>
        <h3 className="mt-6 text-sm font-semibold text-slate-300">Dub into</h3><div className="mt-3 grid grid-cols-2 gap-2">{choices.map(t => <label key={t.code} className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-sm ${targets.includes(t.code) ? 'border-violet-400/50 bg-violet-400/10 text-white' : 'border-white/10 text-slate-400'}`}><input className="accent-violet-500" type="checkbox" checked={targets.includes(t.code)} onChange={() => toggle(t.code)} />{t.label}</label>)}</div>
        <button disabled={uploading} className="mt-6 w-full rounded-xl bg-violet-500 py-3 font-semibold text-white hover:bg-violet-400 disabled:opacity-50">{uploading ? 'Uploading…' : 'Generate dubbed video →'}</button>{error && <p role="alert" className="mt-3 text-sm text-rose-300">{error}</p>}</form>
      <div className="rounded-3xl border border-white/10 bg-[#111624]/90 p-6"><div className="flex items-center justify-between"><h2 className="text-lg font-semibold">Library</h2><span className="text-xs text-slate-500">{jobs.length} videos</span></div><div className="mt-4 space-y-2">{jobs.length ? jobs.map(j => <button key={j.videoId} onClick={() => setActiveId(j.videoId)} className={`w-full rounded-xl border p-3 text-left ${activeId === j.videoId ? 'border-violet-400/40 bg-violet-400/10' : 'border-white/5 bg-white/3 hover:bg-white/5'}`}><span className="block truncate text-sm font-medium">{j.filename}</span><span className={`mt-1 block text-xs ${j.status === 'error' ? 'text-rose-300' : j.status === 'ready' ? 'text-emerald-300' : 'text-slate-400'}`}>{j.status.replaceAll('_', ' ')} · {j.progress}%</span></button>) : <p className="text-sm text-slate-500">No videos yet.</p>}</div></div>
    </aside><main className="space-y-6"><section className="rounded-3xl border border-white/10 bg-[#111624]/90 p-6 md:p-8"><div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-xs font-bold uppercase tracking-widest text-violet-300">Processing pipeline</p><h2 className="mt-2 max-w-xl truncate text-2xl font-semibold">{active?.filename || 'Your next video'}</h2><p className="mt-1 text-sm text-slate-400">{active?.message || 'Upload a video to begin.'}</p></div>{active && <span className={`rounded-full px-3 py-1 text-xs font-semibold ${active.status === 'ready' ? 'bg-emerald-400/10 text-emerald-300' : active.status === 'error' ? 'bg-rose-400/10 text-rose-300' : 'bg-violet-400/10 text-violet-300'}`}>{active.status.replaceAll('_', ' ')}</span>}</div>
      <div className="mt-6 h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-gradient-to-r from-violet-600 to-cyan-400 transition-all duration-500" style={{ width: `${active?.progress || 0}%` }} /></div><div className="mt-2 text-right text-xs text-slate-500">{active?.progress || 0}%</div>
      <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-5">{steps.map((step, index) => <div key={step.label} className={`rounded-xl border p-3 ${stage > index ? 'border-emerald-400/20 bg-emerald-400/5' : stage === index ? 'border-violet-400/50 bg-violet-400/10' : 'border-white/5 bg-white/3'}`}><span className={`mb-2 flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${stage >= index ? 'bg-violet-400 text-[#100d20]' : 'bg-white/10 text-slate-500'}`}>{stage > index ? '✓' : index + 1}</span><span className="text-xs text-slate-300">{step.label}</span></div>)}</div>{active?.error && <div className="mt-5"><p role="alert" className="rounded-xl bg-rose-500/10 p-3 text-sm text-rose-200">{active.error}</p><button className="mt-3 rounded-xl bg-violet-500 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-400" onClick={retry}>Retry saved job</button></div>}</section>
      {active?.status === 'ready' ? <><Player key={active.videoId} job={active} /><button className="rounded-xl border border-white/15 px-4 py-2 text-sm text-slate-300 hover:bg-white/5" onClick={retry}>Rebuild with current audio pipeline</button></> : <div className="flex aspect-video items-center justify-center rounded-3xl border border-white/10 bg-[#101522] text-center text-slate-500"><div><div className="mb-3 text-5xl">▶</div><p>{active ? 'Your player will appear when processing finishes.' : 'Your dubbed video will appear here.'}</p></div></div>}
    </main></div>
  </div></div>;
}
