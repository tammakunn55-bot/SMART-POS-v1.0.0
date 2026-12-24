// เล่นเสียงแจ้งเตือนตามเหตุการณ์ในโปรแกรม
let audioContext;

export function playSoundEffect(type, enabled) {
  if (!enabled) return false;
  const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioContextClass) return false;
  try {
    audioContext ||= new AudioContextClass();
    const sounds = {
      price: [880, 660],
      warning: [330, 220],
      success: [523, 659, 784]
    };
    const notes = sounds[type] || sounds.price;
    const startAt = audioContext.currentTime;
    notes.forEach((frequency, index) => {
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      const start = startAt + index * 0.09;
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.12, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.12);
      oscillator.connect(gain);
      gain.connect(audioContext.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.13);
    });
    if (audioContext.state === 'suspended') audioContext.resume().catch(error => console.warn('[SMART-POS] audio unavailable:', error.message || error));
    return true;
  } catch (error) {
    console.warn('[SMART-POS] audio unavailable:', error.message || error);
    return false;
  }
}
