// SonaDSP
import { REAL_TARGETS, TARGET_GRID_POINTS } from './targets-data.js';
import {
  SQUIG_SITES, findSite, makeCustomSite, loadPhoneBook, searchEntries, loadMeasurement,
  parseFrPoints, resampleToGrid, averageCurvesDb, entryToShareTuple, entryFromShareTuple, SquigFetchError
} from './squig.js';
import { fitParametricEqAsync, SOLVER_SR, TREBLE_MODES, DEFAULT_OPTIONS as SOLVER_DEFAULTS } from './solver.js';
import { parsePromptIntent, sanitizeAiBands } from './intent.js';
import { EQ_MAX_BANDS, BAND_GAIN_LIMIT_DB } from './constants.js';
import { computeBiquadCoeffs } from './biquad.js';
import { buildWorkletSource } from './worklet.js';
import { describeAudioMetadata, formatHz, parseAudioContainerInfo } from './audio-info.js';
import {
  buildAutoEqParametricText, buildCamillaYaml, buildDspJson, buildEasyEffectsPreset, buildWaveletGraphicEq,
  encodeWavFloat32Mono, exportIrLength, renderImpulseResponse, rmsDeviationDb
} from './export.js';
import {
  IMPORT_PREAMP_MAX_DB, IMPORT_PREAMP_MIN_DB, impClamp, impFmt, parseEqualizerApo, parsePresetBuffer
} from './import.js';

// The canvas is redrawn when something changed, every frame while audio plays or a band is dragged, and
// at a slow idle rate as a safety net. Anything that changes what the graph shows calls requestRedraw().
let canvasDirty = true;
function requestRedraw() { canvasDirty = true; }

// If the Content-Security-Policy in index.html ever blocks something, say so instead of failing silently.
let cspNoticeShown = false;
document.addEventListener('securitypolicyviolation', (e) => {
  console.warn('[CSP] blocked:', e.violatedDirective, e.blockedURI || '(inline)', e.sourceFile ? `${e.sourceFile}:${e.lineNumber}` : '');
  if (cspNoticeShown) return;
  cspNoticeShown = true;
  showToast(`The browser's security policy blocked something (${e.violatedDirective}${e.blockedURI ? ': ' + e.blockedURI : ''}). If a feature stopped working, remove the Content-Security-Policy tag from index.html and report it.`);
});
      // ====================================================================
      // 1. CONSTANTS & LOGARITHMIC FREQUENCY GRID (512 POINTS, 20Hz - 20kHz)
      // ====================================================================
      const NUM_FREQ_POINTS = 512;
      const MIN_FREQ = 20;
      const MAX_FREQ = 20000;
      const MIN_LOG_F = Math.log10(MIN_FREQ);
      const MAX_LOG_F = Math.log10(MAX_FREQ);

      const LOG_FREQS = new Float32Array(NUM_FREQ_POINTS);
      for (let i = 0; i < NUM_FREQ_POINTS; i++) {
        LOG_FREQS[i] = Math.pow(10, MIN_LOG_F + (i / (NUM_FREQ_POINTS - 1)) * (MAX_LOG_F - MIN_LOG_F));
      }

      const ISO_OCTAVES = [
        { freq: 31.5, label: '31' },
        { freq: 63, label: '63' },
        { freq: 125, label: '125' },
        { freq: 250, label: '250' },
        { freq: 500, label: '500' },
        { freq: 1000, label: '1k' },
        { freq: 2000, label: '2k' },
        { freq: 4000, label: '4k' },
        { freq: 8000, label: '8k' },
        { freq: 16000, label: '16k' }
      ];

      const BAND_COLORS = [
        '#C83E2B', // Vermilion
        '#235789', // Cobalt
        '#1D5B4C', // Forest
        '#B86B28', // Amber Bronze
        '#6A4C73', // Plum
        '#1D7072', // Deep Teal
        '#9E473B', // Sienna
        '#4A5859', // Slate
        '#7F5539', // Umber
        '#3B6E5C'  // Pine
      ];

      const FILTER_TYPES = [
        { value: 'peaking', short: 'PK', apo: 'PK', label: 'PK (Peaking)' },
        { value: 'lowshelf', short: 'LSQ', apo: 'LSC', label: 'LSQ (Low Shelf)' },
        { value: 'highshelf', short: 'HSQ', apo: 'HSC', label: 'HSQ (High Shelf)' },
        { value: 'lowpass', short: 'LP', apo: 'LPQ', label: 'LP (Low Pass)' },
        { value: 'highpass', short: 'HP', apo: 'HPQ', label: 'HP (High Pass)' }
      ];

      // ====================================================================
      // 2. BUILT-IN HIGH-PRECISION IEM PROFILES & CUSTOMIZABLE TARGET ENGINE
      // ====================================================================
      function gaussianBell(logF, centerHz, widthOctaves, gainDb) {
        const logC = Math.log10(centerHz);
        const sigma = widthOctaves * 0.30103;
        return gainDb * Math.exp(-Math.pow((logF - logC) / Math.max(0.02, sigma), 2));
      }

      // Evaluate Target Curve with Live Target Tilt (dB/octave around 1kHz) & Bass Shelf Boost (dB below 105Hz)
      function evaluateRawTargetDb(targetId, f, tiltDbPerOct, bassShelfDb) {
        if (targetId === 'none') return 0;
        const logF = Math.log10(f);

        // User-controlled low-shelf bass boost below 105Hz
        const customBassShelf = bassShelfDb / (1 + Math.pow(f / 95, 2.15));
        // User-controlled spectral tilt pivoted at 1000Hz
        const customTilt = tiltDbPerOct * Math.log2(f / 1000);

        if (isRealTarget(targetId)) {
          // Published target data + the same user tilt / bass-shelf controls as the others
          return evalRealTargetDb(targetId, f) + customBassShelf + customTilt;
        }

        if (targetId === 'jm1') {
          // JM-1 Population Average Diffuse Field ear-gain + concha dip + user Tilt & Bass Shelf
          const earGain = gaussianBell(logF, 2850, 1.35, 6.8) + gaussianBell(logF, 4500, 0.9, 2.1);
          const conchaDip = gaussianBell(logF, 7200, 0.55, -2.0);
          return customBassShelf + customTilt + earGain + conchaDip;
        }

        if (targetId === 'ief2023') {
          const earGain = gaussianBell(logF, 2900, 1.4, 6.2) + gaussianBell(logF, 4800, 0.85, 1.5);
          const trebleTaper = f > 4000 ? -2.2 * Math.log10(f / 4000) : 0;
          return customBassShelf + (customTilt * 0.65) + earGain + trebleTaper;
        }

        if (targetId === 'harman2019') {
          const midTuck = gaussianBell(logF, 230, 1.1, -1.6);
          const earGain = gaussianBell(logF, 3150, 1.25, 8.2);
          const airPeak = gaussianBell(logF, 9200, 0.7, 2.2);
          return customBassShelf + (customTilt * 0.5) + midTuck + earGain + airPeak;
        }

        if (targetId === 'df_5128') {
          const earGain = gaussianBell(logF, 2750, 1.35, 8.0) + gaussianBell(logF, 5200, 0.9, 2.8);
          const dip = gaussianBell(logF, 7800, 0.5, -2.4);
          return customBassShelf + customTilt + earGain + dip;
        }

        return 0;
      }

      const BUILTIN_IEM_PROFILES = {
        simgot_em6l: {
          name: 'Simgot EM6L (711 Coupler)',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              5.4 / (1 + Math.pow(f / 115, 1.85)) +
              gaussianBell(logF, 210, 1.2, 0.9) +
              gaussianBell(logF, 2950, 1.25, 7.2) +
              gaussianBell(logF, 4650, 0.65, 3.6) +
              gaussianBell(logF, 6200, 0.45, -2.2) +
              gaussianBell(logF, 8200, 0.40, 2.8) +
              gaussianBell(logF, 12800, 0.60, 1.5)
            );
          }
        },
        crinear_daybreak: {
          name: 'CrinEar Daybreak (5128 / DF)',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              4.6 / (1 + Math.pow(f / 82, 2.2)) +
              -0.75 * Math.log2(f / 500) +
              gaussianBell(logF, 2800, 1.35, 6.5) +
              gaussianBell(logF, 4300, 0.85, 1.8) +
              gaussianBell(logF, 7400, 0.50, -1.5) +
              gaussianBell(logF, 11500, 0.65, 1.2)
            );
          }
        },
        truthear_hexa: {
          name: 'Truthear Hexa',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              4.2 / (1 + Math.pow(f / 72, 2.3)) +
              gaussianBell(logF, 180, 1.0, -0.7) +
              gaussianBell(logF, 2900, 1.3, 6.4) +
              gaussianBell(logF, 8100, 0.42, 2.4)
            );
          }
        },
        moondrop_blessing3: {
          name: 'Moondrop Blessing 3',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              3.5 / (1 + Math.pow(f / 75, 2.1)) +
              gaussianBell(logF, 240, 1.1, -0.9) +
              gaussianBell(logF, 3050, 1.25, 7.6) +
              gaussianBell(logF, 4700, 0.7, 2.8) +
              gaussianBell(logF, 11000, 0.7, 1.8)
            );
          }
        },
        moondrop_variations: {
          name: 'Moondrop Variations',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              7.2 / (1 + Math.pow(f / 78, 2.5)) +
              gaussianBell(logF, 250, 1.0, -1.8) +
              gaussianBell(logF, 3100, 1.25, 7.8) +
              gaussianBell(logF, 11500, 0.65, 2.6)
            );
          }
        },
        thieaudio_monarch_mk3: {
          name: 'Thieaudio Monarch MkIII',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              6.2 / (1 + Math.pow(f / 85, 2.2)) +
              gaussianBell(logF, 230, 1.0, -0.8) +
              gaussianBell(logF, 2900, 1.3, 6.9) +
              gaussianBell(logF, 5200, 0.6, 2.2) +
              gaussianBell(logF, 13000, 0.6, 3.1)
            );
          }
        },
        '7hz_zero2': {
          name: '7Hz x Crinacle Zero:2',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              5.8 / (1 + Math.pow(f / 110, 1.9)) +
              gaussianBell(logF, 2850, 1.3, 6.1) +
              (f > 5000 ? -2.2 * Math.log10(f / 5000) : 0)
            );
          }
        },
        dunu_davinci: {
          name: 'Dunu x Gizaudio DaVinci',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              6.8 / (1 + Math.pow(f / 115, 2.0)) +
              gaussianBell(logF, 220, 1.1, 1.1) +
              gaussianBell(logF, 2750, 1.3, 5.8) +
              (f > 4500 ? -3.0 * Math.log10(f / 4500) : 0)
            );
          }
        },
        sennheiser_ie200: {
          name: 'Sennheiser IE 200',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              5.0 / (1 + Math.pow(f / 100, 1.9)) +
              gaussianBell(logF, 1450, 0.9, -1.6) +
              gaussianBell(logF, 3100, 1.1, 5.5) +
              gaussianBell(logF, 8600, 0.45, 3.8)
            );
          }
        },
        letshuoer_s12pro: {
          name: 'Letshuoer S12 Pro',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              5.6 / (1 + Math.pow(f / 115, 1.85)) +
              gaussianBell(logF, 2400, 1.2, 5.5) +
              gaussianBell(logF, 4800, 0.7, 3.4) +
              gaussianBell(logF, 8200, 0.55, 4.2) +
              gaussianBell(logF, 11800, 0.6, 2.9)
            );
          }
        },
        sony_ier_m9: {
          name: 'Sony IER-M9',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              4.8 / (1 + Math.pow(f / 120, 1.8)) +
              gaussianBell(logF, 250, 1.1, 1.2) +
              gaussianBell(logF, 2700, 1.2, 5.2) +
              gaussianBell(logF, 5800, 0.6, -2.5) +
              gaussianBell(logF, 11000, 0.7, 1.4)
            );
          }
        },
        etymotic_er2xr: {
          name: 'Etymotic ER2XR',
          evalDb: (f) => {
            const logF = Math.log10(f);
            return (
              3.6 / (1 + Math.pow(f / 95, 2.1)) +
              gaussianBell(logF, 2650, 1.25, 8.4) +
              (f > 6000 ? -3.8 * Math.log10(f / 6000) : 0)
            );
          }
        },
        flat_none: {
          name: 'Flat / No IEM (Track EQ Only)',
          evalDb: () => 0
        }
      };

      // ====================================================================
      // 3. APPLICATION STATE & FULL AUTOEQ 6,000+ CATALOG STATE
      // ====================================================================
      const state = {
        selectedIemKey: 'simgot_em6l',
        customIemCurve: null,
        customIemName: '',
        activeAutoEqEntry: null, // Holds { name, relPath, source, rig } when an AutoEq GitHub model is loaded
        activeSquigEntry: null,  // Holds a squig.link catalog entry when a Squig.link measurement is loaded
        solver: { maxBands: SOLVER_DEFAULTS.maxBands, treble: SOLVER_DEFAULTS.treble }, // AutoEQ settings

        targetCurveKey: 'real:harman_ie_2019',
        targetCustomCurve: null, // Used when targetCurveKey === 'iem:custom' (AutoEq model set as target)
        targetCustomName: '',
        targetCustomSource: null, // { k: 'ae'|'sq', entry } so a shared link can re-fetch an 'iem:custom' target
        targetTiltDbPerOct: 0.0, // published targets already contain their own bass shelf
        targetBassShelfDb: 0.0,
        normFreqHz: 500,
        normRefSpl: 60.0,

        isEqActive: true,
        preampDb: -3.8,
        autoPreamp: true,
        selectedBandId: 'b1',
        history: [], // undo stack of band snapshots (most recent last)

        showLiveFft: true,
        fftGainOffsetDb: 14,

        audioSourceType: 'synth',
        fileName: 'Reference Groove (Built-in)',
        isPlaying: false,
        duration: 8.0,
        ltasBands: ISO_OCTAVES.map((o) => ({ ...o, db: -4.0 })),

        // Full 6,000+ AutoEq Index State
        autoEqCatalog: [],
        autoEqLoaded: false,

        // AI Config
        apiEndpoint: 'https://api.openai.com/v1/chat/completions',
        modelId: 'gpt-4o',
        apiKey: '',
        useFallback: true,
        uploadedGraphDataUrl: null,

        bands: [
          { id: 'b1', enabled: true, filterType: 'lowshelf', frequency: 75, gain: 2.2, Q: 0.71, rationale: 'Sub-bass shelf alignment' },
          { id: 'b2', enabled: true, filterType: 'peaking', frequency: 215, gain: -1.8, Q: 1.35, rationale: 'Clean lower-midrange warmth' },
          { id: 'b3', enabled: true, filterType: 'peaking', frequency: 1850, gain: 1.2, Q: 1.40, rationale: 'Center vocal articulation' },
          { id: 'b4', enabled: true, filterType: 'peaking', frequency: 4650, gain: -3.4, Q: 3.10, rationale: 'Tame 4.65kHz upper-midrange glare' },
          { id: 'b5', enabled: true, filterType: 'peaking', frequency: 8200, gain: -2.6, Q: 4.00, rationale: 'Smooth 8.2kHz coupler peak' }
        ]
      };

      const stockIemSplArray = new Float32Array(NUM_FREQ_POINTS);
      const targetSplArray = new Float32Array(NUM_FREQ_POINTS);
      const compositeEqDbArray = new Float32Array(NUM_FREQ_POINTS);

      // ====================================================================
      // 3b. IEM-AS-TARGET HELPERS
      // Target keys: 'jm1' | 'ief2023' | 'harman2019' | 'df_5128' | 'none'
      //              'iem:<builtinKey>'  -> a built-in IEM profile used as the target
      //              'iem:custom'        -> an AutoEq model loaded via the "Target" button
      // ====================================================================
      const TARGET_DEFAULTS = {
        jm1: { tilt: -0.8, bass: 4.5 },
        ief2023: { tilt: -0.4, bass: 3.5 },
        harman2019: { tilt: -0.2, bass: 6.5 },
        df_5128: { tilt: 0.0, bass: 0.0 }
      };

      function isIemTarget(key) {
        return typeof key === 'string' && key.startsWith('iem:');
      }

      // ---- Published targets (real data, see js/targets-data.js) ----
      const REAL_TARGET_MAP = new Map(REAL_TARGETS.map((t) => [t.id, t]));
      const DEFAULT_TARGET_KEY = 'real:harman_ie_2019';
      const LEGACY_TARGET_KEYS = ['jm1', 'ief2023', 'harman2019', 'df_5128', 'none'];

      function isRealTarget(key) {
        return typeof key === 'string' && key.startsWith('real:') && REAL_TARGET_MAP.has(key.slice(5));
      }

      // Stored data sits on the grid f[i] = 20 * 1.01^i, so lookup is an index computation.
      function evalRealTargetDb(key, f) {
        const db = REAL_TARGET_MAP.get(key.slice(5)).db;
        const x = Math.log(f / 20) / Math.log(1.01);
        if (x <= 0) return db[0];
        if (x >= TARGET_GRID_POINTS - 1) return db[TARGET_GRID_POINTS - 1];
        const i = Math.floor(x);
        return db[i] + (x - i) * (db[i + 1] - db[i]);
      }

      // Anything arriving from a share link or storage must pass this before it becomes state.
      function isValidTargetKey(key) {
        if (typeof key !== 'string') return false;
        if (LEGACY_TARGET_KEYS.includes(key) || isRealTarget(key)) return true;
        return isIemTarget(key) && key !== 'iem:custom' && Boolean(BUILTIN_IEM_PROFILES[key.slice(4)]);
      }

      function getTargetLabel() {
        const k = state.targetCurveKey;
        if (k === 'iem:custom') return state.targetCustomName || 'Custom IEM';
        if (isIemTarget(k)) return BUILTIN_IEM_PROFILES[k.slice(4)]?.name || 'IEM';
        if (isRealTarget(k)) return REAL_TARGET_MAP.get(k.slice(5)).name;
        return k.toUpperCase();
      }

      function getTargetDefaults(key) {
        if (key === 'none') return null;
        if (isIemTarget(key) || isRealTarget(key)) return { tilt: 0.0, bass: 0.0 };
        return TARGET_DEFAULTS[key] || { tilt: 0.0, bass: 0.0 };
      }

      function evalIemTargetRaw(i) {
        const k = state.targetCurveKey;
        const f = LOG_FREQS[i];
        let base = 0;
        if (k === 'iem:custom') {
          base = state.targetCustomCurve ? state.targetCustomCurve[i] : 0;
        } else {
          base = BUILTIN_IEM_PROFILES[k.slice(4)]?.evalDb(f) ?? 0;
        }
        const bass = state.targetBassShelfDb / (1 + Math.pow(f / 95, 2.15));
        const tilt = state.targetTiltDbPerOct * Math.log2(f / 1000);
        return base + bass + tilt;
      }

      function syncTargetSlidersUi() {
        const t = state.targetTiltDbPerOct;
        const b = state.targetBassShelfDb;
        const tiltSlider = document.getElementById('tiltSlider');
        const tiltReadout = document.getElementById('tiltReadout');
        const bassSlider = document.getElementById('bassShelfSlider');
        const bassReadout = document.getElementById('bassShelfReadout');
        if (tiltSlider) tiltSlider.value = t;
        if (tiltReadout) tiltReadout.textContent = `${t > 0 ? '+' : ''}${t.toFixed(1)} dB/oct`;
        if (bassSlider) bassSlider.value = b;
        if (bassReadout) bassReadout.textContent = `${b > 0 ? '+' : ''}${b.toFixed(1)} dB`;
        updateRigHint();
      }

      function populateRealTargetOptions() {
        const sel = document.getElementById('targetSelect');
        if (!sel || sel.querySelector('optgroup[data-real-targets]')) return;
        const grp = document.createElement('optgroup');
        grp.label = 'Published targets (measured data)';
        grp.setAttribute('data-real-targets', '1');
        REAL_TARGETS.forEach((t) => {
          const o = document.createElement('option');
          o.value = `real:${t.id}`;
          o.textContent = t.name;
          o.title = `${t.source}. ${t.note}`;
          grp.appendChild(o);
        });
        sel.prepend(grp);
        if (Array.from(sel.options).some((o) => o.value === state.targetCurveKey)) sel.value = state.targetCurveKey;
        syncTargetSlidersUi();
      }

      // ---- Rig-mismatch hint: a 5128 measurement against a 711-type target (or the reverse) ----
      function rigClassOf(rigString) {
        const r = String(rigString || '').toLowerCase();
        if (r.includes('5128')) return '5128';
        if (r.includes('kemar')) return 'kemar';
        if (r.includes('711')) return '711';
        return 'unknown';
      }

      function currentIemRig() {
        if (state.selectedIemKey !== 'custom') return 'unknown';
        const e = state.activeAutoEqEntry || state.activeSquigEntry;
        return e ? rigClassOf(e.rig) : 'unknown';
      }

      function currentTargetRig() {
        const k = state.targetCurveKey;
        if (isRealTarget(k)) return rigClassOf(REAL_TARGET_MAP.get(k.slice(5)).rig);
        if (k === 'df_5128') return '5128';
        if (k === 'iem:custom' && state.targetCustomSource) return rigClassOf(state.targetCustomSource.entry.rig);
        return 'unknown';
      }

      function updateRigHint() {
        let el = document.getElementById('rigHint');
        const sel = document.getElementById('targetSelect');
        if (!el && sel) {
          el = document.createElement('div');
          el.id = 'rigHint';
          el.className = 'hidden w-full text-[11px] font-semibold text-[#C97026]';
          sel.insertAdjacentElement('afterend', el);
        }
        if (!el) return;
        const iem = currentIemRig();
        const tgt = currentTargetRig();
        if (iem !== 'unknown' && tgt !== 'unknown' && iem !== tgt) {
          el.textContent = `Rig mismatch: this measurement is from a ${iem} rig but the target is defined for ${tgt}. The two rigs read differently (mostly above about 2 kHz), so the EQ will be off. Pick a target made for the same rig.`;
          el.classList.remove('hidden');
        } else {
          el.classList.add('hidden');
        }
      }

      function populateIemTargetOptions() {
        const sel = document.getElementById('targetSelect');
        if (!sel || sel.querySelector('optgroup[data-iem-targets]')) return;
        const grp = document.createElement('optgroup');
        grp.label = 'IEM as target';
        grp.setAttribute('data-iem-targets', '1');
        Object.entries(BUILTIN_IEM_PROFILES).forEach(([key, p]) => {
          if (key === 'flat_none') return;
          const o = document.createElement('option');
          o.value = `iem:${key}`;
          o.textContent = `${p.name} (approx.)`;
          grp.appendChild(o);
        });
        sel.appendChild(grp);
      }

      // The built-in IEM profiles are smooth synthetic approximations of each model's measured
      // response, not measurements. Say so in the dropdown; real data comes from the AutoEq search.
      const APPROX_NOTE = 'Built-in curve is an approximation, not a measurement. Use the AutoEq search for real data.';
      function labelApproximateIemProfiles() {
        const sel = document.getElementById('iemSelect');
        if (!sel) return;
        Array.from(sel.options).forEach((opt) => {
          if (opt.value === 'flat_none' || !BUILTIN_IEM_PROFILES[opt.value]) return;
          if (!opt.textContent.includes('(approx.)')) opt.textContent = `${opt.textContent.trim()} (approx.)`;
        });
        sel.title = APPROX_NOTE;
      }

      function setCustomIemTarget(curve, name, source = null) {
        state.targetCustomCurve = curve;
        state.targetCustomName = name;
        state.targetCustomSource = source;
        state.targetCurveKey = 'iem:custom';
        state.targetTiltDbPerOct = 0.0;
        state.targetBassShelfDb = 0.0;

        const sel = document.getElementById('targetSelect');
        let opt = sel.querySelector('option[value="iem:custom"]');
        if (!opt) {
          opt = document.createElement('option');
          opt.value = 'iem:custom';
          sel.prepend(opt);
        }
        opt.textContent = `Target: ${name}`;
        sel.value = 'iem:custom';

        syncTargetSlidersUi();
        syncWebAudioBiquadNodes();
      }

      // ====================================================================
      // 4. ENTIRE AUTOEQ 6,000+ GITHUB LIBRARY INDEXER & FETCHER
      // ====================================================================
      // Shown only when neither the live AutoEq index nor a cached copy is available. These
      // paths are not guaranteed to match the current AutoEq folder layout: a 404 on one of
      // them triggers a lookup by name in the live index (see resolveAutoEqEntryFromIndex).
      const CURATED_FALLBACK_CATALOG = [
        { name: 'Simgot EM6L', relPath: 'oratory1990/in-ear/Simgot%20EM6L', source: 'oratory1990', rig: 'in-ear' },
        { name: 'Simgot EA500 LM', relPath: 'crinacle/711%20in-ear/Simgot%20EA500%20LM', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Simgot SuperMix 4', relPath: 'crinacle/711%20in-ear/Simgot%20SuperMix%204', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Truthear Hexa', relPath: 'crinacle/711%20in-ear/Truthear%20Hexa', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Truthear Nova', relPath: 'crinacle/711%20in-ear/Truthear%20Nova', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Truthear x Crinacle Zero:RED', relPath: 'crinacle/711%20in-ear/Truthear%20x%20Crinacle%20Zero%20RED', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Moondrop Blessing 3', relPath: 'crinacle/711%20in-ear/Moondrop%20Blessing%203', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Moondrop Variations', relPath: 'crinacle/711%20in-ear/Moondrop%20Variations', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Moondrop Chu II', relPath: 'crinacle/711%20in-ear/Moondrop%20Chu%202', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Moondrop Dusk', relPath: 'crinacle/711%20in-ear/Moondrop%20x%20Crinacle%20Dusk%20(Default)', source: 'crinacle', rig: '711 in-ear' },
        { name: '7Hz Salnotes Zero 2', relPath: 'crinacle/711%20in-ear/7Hz%20Salnotes%20Zero%202', source: 'crinacle', rig: '711 in-ear' },
        { name: '7Hz Timeless', relPath: 'crinacle/711%20in-ear/7Hz%20Timeless', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Sennheiser IE 200', relPath: 'oratory1990/in-ear/Sennheiser%20IE%20200', source: 'oratory1990', rig: 'in-ear' },
        { name: 'Sennheiser IE 600', relPath: 'oratory1990/in-ear/Sennheiser%20IE%20600', source: 'oratory1990', rig: 'in-ear' },
        { name: 'Sennheiser HD 600', relPath: 'oratory1990/over-ear/Sennheiser%20HD%20600', source: 'oratory1990', rig: 'over-ear' },
        { name: 'Sennheiser HD 650', relPath: 'oratory1990/over-ear/Sennheiser%20HD%20650', source: 'oratory1990', rig: 'over-ear' },
        { name: 'Letshuoer S12 Pro', relPath: 'crinacle/711%20in-ear/Letshuoer%20S12%20Pro', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Thieaudio Monarch MkIII', relPath: 'crinacle/711%20in-ear/ThieAudio%20Monarch%20Mk3', source: 'crinacle', rig: '711 in-ear' },
        { name: 'Etymotic ER2XR', relPath: 'oratory1990/in-ear/Etymotic%20ER2XR', source: 'oratory1990', rig: 'in-ear' },
        { name: 'Sony IER-M9', relPath: 'crinacle/711%20in-ear/Sony%20IER-M9', source: 'crinacle', rig: '711 in-ear' }
      ];

      // Both mirrors serve the same files. raw.githubusercontent.com is tried first.
      const AUTOEQ_RESULTS_BASES = [
        'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results',
        'https://cdn.jsdelivr.net/gh/jaakkopasanen/AutoEq@master/results'
      ];
      const AUTOEQ_INDEX_CACHE_KEY = 'sonadsp.autoeq.index.v1';

      function safeDecodeURIComponent(s) {
        try { return decodeURIComponent(s); } catch (_) { return s; }
      }

      // Turns an AutoEq index path (or one from a share link, which is untrusted) into a
      // percent-encoded path under results/. Returns null for anything that is not a plain
      // relative path, so a crafted link cannot walk out of results/. Safe to apply twice.
      function normalizeAutoEqRelPath(raw) {
        if (typeof raw !== 'string') return null;
        const segs = raw.trim().replace(/^\.?\//, '').split('/');
        if (segs.length < 2) return null;
        const out = [];
        for (const seg of segs) {
          const dec = safeDecodeURIComponent(seg);
          if (!dec || dec === '.' || dec === '..' || /[\\/]/.test(dec)) return null;
          // encodeURIComponent leaves ! ' ( ) * alone; encode them too so every character
          // that can confuse a URL or a Markdown link is escaped.
          out.push(encodeURIComponent(dec).replace(/[!'()*]/g,
            (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()));
        }
        return out.join('/');
      }

      // Parses results/INDEX.md. Lines look like:
      //   - [Model](./source/rig/Model%20Name) by source on rig
      // The path is cut at the ')' that precedes " by ", not at the first ')', so model
      // folders containing parentheses, such as "Dusk (Default)", are kept.
      function parseAutoEqIndex(mdText) {
        const entries = [];
        let candidates = 0;
        for (const line of mdText.split(/\r?\n/)) {
          const t = line.trim();
          if (!t.startsWith('- [')) continue;
          candidates++;
          const sep = t.indexOf('](./');
          if (sep < 0) continue;
          const name = t.slice(3, sep).trim();
          const rest = t.slice(sep + 4);
          let end = rest.lastIndexOf(') by ');
          if (end < 0 && rest.endsWith(')')) end = rest.length - 1;
          if (end < 0 || !name) continue;
          const relPath = normalizeAutoEqRelPath(rest.slice(0, end));
          if (!relPath) continue;
          const segs = relPath.split('/').map(safeDecodeURIComponent);
          entries.push({
            name,
            relPath,
            source: segs[0] || 'AutoEq',
            rig: segs.length > 2 ? segs[1] : 'in-ear'
          });
        }
        return { entries, candidates };
      }

      // Fetches results/<subPath> from the first mirror that answers AND whose body passes
      // accept(text) (return a truthy value; it comes back as .value). Every failure is
      // logged with its URL and reason, and summarised in .reasons for the UI.
      async function fetchAutoEqResult(subPath, accept) {
        const reasons = [];
        const statuses = [];
        for (const base of AUTOEQ_RESULTS_BASES) {
          const url = `${base}/${subPath}`;
          try {
            const resp = await fetch(url);
            if (!resp.ok) {
              statuses.push(resp.status);
              reasons.push(`HTTP ${resp.status}`);
              console.warn(`[AutoEq] ${resp.status} for ${url}`);
              continue;
            }
            const text = await resp.text();
            const value = accept ? accept(text) : text;
            if (value) return { value, url, reasons, statuses };
            reasons.push('file had no usable data');
            console.warn(`[AutoEq] no usable data in ${url}`);
          } catch (err) {
            reasons.push('network error or blocked request');
            console.warn(`[AutoEq] request failed for ${url}`, err);
          }
        }
        return { value: null, url: null, reasons: Array.from(new Set(reasons)), statuses };
      }

      function describeAutoEqFailure(result) {
        if (result.statuses.length && result.statuses.every((s) => s === 404)) {
          return 'not found in AutoEq (HTTP 404).';
        }
        return result.reasons.join(' / ') || 'unknown error';
      }

      let autoEqIndexLoading = false;

      async function fetchFullAutoEqMasterIndex() {
        if (autoEqIndexLoading) return;
        autoEqIndexLoading = true;
        const badge = document.getElementById('autoEqIndexBadge');
        try {
          if (!state.autoEqLoaded) {
            state.autoEqCatalog = CURATED_FALLBACK_CATALOG.slice();
            renderAutoEqSearchResults();
          }

          let applied = false;
          let note = '';

          const live = await fetchAutoEqResult('INDEX.md', (text) => {
            const parsed = parseAutoEqIndex(text);
            if (parsed.entries.length <= 100) return null;
            parsed.text = text;
            return parsed;
          });

          if (live.value) {
            const { entries, candidates, text } = live.value;
            state.autoEqCatalog = entries;
            state.autoEqLoaded = true;
            applied = true;
            if (entries.length < candidates) {
              note = `${candidates - entries.length} index lines could not be read`;
              console.warn(`[AutoEq] parsed ${entries.length} of ${candidates} index lines`);
            }
            try { localStorage.setItem(AUTOEQ_INDEX_CACHE_KEY, text); } catch (_) {}
            if (badge) badge.textContent = `Search AutoEq (${entries.length.toLocaleString()})`;
          } else {
            // Live index unavailable: fall back to the last good copy, if any.
            try {
              const cached = localStorage.getItem(AUTOEQ_INDEX_CACHE_KEY);
              if (cached) {
                const parsed = parseAutoEqIndex(cached);
                if (parsed.entries.length > 100) {
                  state.autoEqCatalog = parsed.entries;
                  state.autoEqLoaded = true;
                  applied = true;
                  note = `live index unavailable (${describeAutoEqFailure(live)}); using cached copy`;
                  if (badge) badge.textContent = `Search AutoEq (${parsed.entries.length.toLocaleString()}, cached)`;
                }
              }
            } catch (_) {}
          }

          if (!applied) {
            note = `AutoEq index unavailable: ${describeAutoEqFailure(live)}`;
            if (badge) badge.textContent = 'Search AutoEq DB';
            showToast(`${note}. Showing a short built-in list.`);
          }
          if (badge) badge.title = note;
          renderAutoEqSearchResults();
        } finally {
          autoEqIndexLoading = false;
        }
      }

      // Finds the live index entry for a model whose stored path no longer resolves
      // (renamed folder, old share link, or a built-in fallback entry).
      async function resolveAutoEqEntryFromIndex(entry) {
        if (!state.autoEqLoaded) await fetchFullAutoEqMasterIndex();
        if (!state.autoEqLoaded) return null;
        const name = String(entry.name || '').toLowerCase();
        const source = String(entry.source || '').toLowerCase();
        const rig = String(entry.rig || '').toLowerCase();
        const same = state.autoEqCatalog.filter((c) =>
          c.name.toLowerCase() === name && c.source.toLowerCase() === source);
        return same.find((c) => c.rig.toLowerCase() === rig) || same[0] || null;
      }

      // Escapes text before it goes into an innerHTML template. Needed for anything that can come
      // from outside the app: the AutoEq index, an AI model's band "rationale", imported files.
      function escapeHtml(value) {
        return String(value == null ? '' : value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function renderAutoEqSearchResults() {
        const box = document.getElementById('autoEqSearchResultsBox');
        if (!box) return;

        const query = (document.getElementById('autoEqLiveSearchInput')?.value || '').trim().toLowerCase();
        const sourceFilter = document.getElementById('sourceFilterSelect')?.value || 'all';

        const tokens = query ? query.split(/\s+/) : [];
        const matches = [];
        const catalog = state.autoEqCatalog;

        for (let i = 0; i < catalog.length; i++) {
          const item = catalog[i];
          if (sourceFilter !== 'all') {
            const sfLower = sourceFilter.toLowerCase();
            if (!item.source.toLowerCase().includes(sfLower) && !item.rig.toLowerCase().includes(sfLower)) {
              continue;
            }
          }

          if (tokens.length > 0) {
            const hay = `${item.name} ${item.source} ${item.rig}`.toLowerCase();
            let allMatch = true;
            for (let t = 0; t < tokens.length; t++) {
              if (!hay.includes(tokens[t])) {
                allMatch = false;
                break;
              }
            }
            if (!allMatch) continue;
          }

          matches.push(item);
          if (matches.length >= 50) break;
        }

        box.innerHTML = '';

        if (matches.length === 0) {
          box.innerHTML = `
            <div class="p-4 text-center text-xs font-semibold text-[#5C5852]">
              No matching models found. Try another keyword or switch filter to "All Rigs".
            </div>
          `;
          return;
        }

        matches.forEach((item) => {
          const row = document.createElement('div');
          row.className = 'px-3 py-2 flex items-center justify-between gap-2 hover:bg-[#F4F0EA] transition cursor-pointer';
          row.innerHTML = `
            <div class="min-w-0 flex-1">
              <div class="text-xs font-bold text-[#1E1D1A] truncate">${escapeHtml(item.name)}</div>
              <div class="text-[11px] text-[#5C5852] truncate">
                <strong class="text-[#2E644C]">${escapeHtml(item.source)}</strong> • <span class="font-mono-num">${escapeHtml(item.rig)}</span>${item.noCsv ? ' • <span class="font-semibold text-[#C84B31]" title="AutoEq publishes no measurement file for this model">EQ only</span>' : ''}
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" class="load-fr-btn px-2.5 py-1 rounded-lg bg-[#C84B31] text-[#FBF9F5] text-[11px] font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"${item.noCsv ? ' disabled title="AutoEq publishes no measurement for this model"' : ''}>
                FR Curve
              </button>
              <button type="button" class="load-both-btn px-2 py-1 rounded-lg bg-[#EFEAE1] hover:bg-[#DED8CC] text-[#1E1D1A] text-[11px] font-bold cursor-pointer" title="Load FR + AutoEq ParametricEQ.txt">
                +PEQ
              </button>
              <button type="button" class="load-target-btn px-2 py-1 rounded-lg bg-[#1D5B4C] text-[#FBF9F5] text-[11px] font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"${item.noCsv ? ' disabled title="AutoEq publishes no measurement for this model"' : ' title="Use this model as the target curve"'}>
                Target
              </button>
            </div>
          `;

          row.querySelector('.load-fr-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            loadModelFromAutoEqGitHub(item, false);
            document.getElementById('autoEqPopover')?.classList.add('hidden');
          });

          row.querySelector('.load-both-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            loadModelFromAutoEqGitHub(item, true);
            document.getElementById('autoEqPopover')?.classList.add('hidden');
          });

          row.querySelector('.load-target-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            loadModelFromAutoEqGitHub(item, false, true);
            document.getElementById('autoEqPopover')?.classList.add('hidden');
          });

          row.addEventListener('click', () => {
            loadModelFromAutoEqGitHub(item, false);
            document.getElementById('autoEqPopover')?.classList.add('hidden');
          });

          box.appendChild(row);
        });
      }

      async function loadModelFromAutoEqGitHub(entry, alsoLoadOfficialPeq = false, asTarget = false, retried = false) {
        const relPath = normalizeAutoEqRelPath(entry && entry.relPath);
        if (!relPath) {
          showToast(`Invalid AutoEq path${entry && entry.name ? ` for ${entry.name}` : ''}.`);
          return;
        }
        // Already known to have no measurement CSV: only the official EQ bands exist.
        if (entry.noCsv) {
          if (asTarget) {
            showToast(`${entry.name}: AutoEq publishes no measurement, so it cannot be used as a target.`);
          } else {
            await loadAutoEqBandsOnly(entry);
          }
          return;
        }
        showToast(`Fetching ${entry.name} (${entry.source}) from AutoEq GitHub...`);
        const folderModelSegment = relPath.split('/').pop();
        const result = await fetchAutoEqResult(
          `${relPath}/${folderModelSegment}.csv`,
          (text) => parseMeasurementTextToCurve(text)
        );
        const loadedCurve = result.value;

        if (!loadedCurve) {
          // A 404 usually means the folder was renamed. Look the model up in the live index
          // by name and try its current path once.
          if (!retried && result.statuses.length && result.statuses.every((s) => s === 404)) {
            const alt = await resolveAutoEqEntryFromIndex(entry);
            if (alt && normalizeAutoEqRelPath(alt.relPath) !== relPath) {
              return loadModelFromAutoEqGitHub(alt, alsoLoadOfficialPeq, asTarget, true);
            }
          }
          // The folder exists in the index but holds no CSV: AutoEq publishes the EQ results
          // for many Crinacle models without his raw measurement.
          if (result.statuses.length && result.statuses.every((s) => s === 404)) {
            entry.noCsv = true;
            renderAutoEqSearchResults();
            if (alsoLoadOfficialPeq && !asTarget) {
              await loadAutoEqBandsOnly(entry);
            } else {
              showToast(`${entry.name}: AutoEq publishes no measurement for this model. Use +PEQ to load its official EQ bands.`);
            }
            return;
          }
          console.error(`[AutoEq] could not load ${entry.name} (${relPath}):`, result.reasons);
          showToast(`Could not load ${entry.name}: ${describeAutoEqFailure(result)}`);
          return;
        }

        if (asTarget) {
          setCustomIemTarget(loadedCurve, `${entry.name} (${entry.source})`, { k: 'ae', entry });
          showToast(`Set ${entry.name} as target`);
          return;
        }

        state.customIemCurve = loadedCurve;
        state.customIemName = `${entry.name} (${entry.source})`;
        state.selectedIemKey = 'custom';
        state.activeAutoEqEntry = entry;
        state.activeSquigEntry = null;

        const sel = document.getElementById('iemSelect');
        let customOpt = sel.querySelector('option[value="custom"]');
        if (!customOpt) {
          customOpt = document.createElement('option');
          customOpt.value = 'custom';
          sel.prepend(customOpt);
        }
        customOpt.textContent = `AutoEq: ${state.customIemName}`;
        sel.value = 'custom';

        document.getElementById('activeIemTitleBadge').textContent = state.customIemName;
        document.getElementById('btnLoadOfficialAutoEqPeq')?.classList.remove('hidden');

        syncWebAudioBiquadNodes();
        updateRigHint();

        if (alsoLoadOfficialPeq) {
          await fetchOfficialAutoEqParametricTxt(entry);
        } else {
          showToast(`Loaded ${entry.name} measurement`);
        }
      }

      async function fetchOfficialAutoEqParametricTxt(entry, { solverFallback = true, silent = false } = {}) {
        if (!entry) return 0;
        const relPath = normalizeAutoEqRelPath(entry.relPath);
        if (!relPath) {
          if (solverFallback) {
            showToast('Invalid AutoEq path; running local AutoEQ solver instead.');
            runAutoEqSolverToCurrentTarget();
          }
          return 0;
        }
        const folderModelSegment = relPath.split('/').pop();
        const result = await fetchAutoEqResult(
          `${relPath}/${folderModelSegment}%20ParametricEQ.txt`,
          (text) => {
            const count = applyEqualizerApoTextToState(text, `Official AutoEq (${entry.source})`);
            return count > 0 ? count : null;
          }
        );
        if (result.value) {
          if (!silent) showToast(`Loaded ${result.value} official AutoEq bands for ${entry.name}`);
          return result.value;
        }
        console.error(`[AutoEq] no ParametricEQ.txt for ${entry.name} (${relPath}):`, result.reasons);
        if (solverFallback) {
          showToast(`Official ParametricEQ.txt unavailable (${describeAutoEqFailure(result)}); running local AutoEQ solver instead.`);
          runAutoEqSolverToCurrentTarget();
        }
        return 0;
      }

      // For models with no published measurement: load only the official EQ bands. The stock
      // curve is left as it was, and no local solver is run (it would fit an unrelated curve).
      async function loadAutoEqBandsOnly(entry) {
        const count = await fetchOfficialAutoEqParametricTxt(entry, { solverFallback: false, silent: true });
        showToast(count
          ? `${entry.name}: AutoEq publishes no measurement for this model. Loaded its ${count} official EQ bands; the stock curve is unchanged.`
          : `${entry.name}: AutoEq publishes no measurement and no readable EQ file for this model.`);
      }

      // ====================================================================
      // 4b. SQUIG.LINK DATABASES (CrinGraph-style reviewer sites)
      // Pure logic (phone book parsing, fetching, resampling) lives in js/squig.js and is unit-tested.
      // ====================================================================
      const SQUIG_PROXY_KEY = 'sonadsp_squig_proxy_v1';
      const squigState = {
        books: new Map(),     // siteId -> { entries, skipped, error }
        customSites: [],
        loadingAll: false,
        tab: 'autoeq'
      };

      function getSquigProxy() {
        try { return localStorage.getItem(SQUIG_PROXY_KEY) || ''; } catch (_) { return ''; }
      }

      function allSquigSites() { return [...SQUIG_SITES, ...squigState.customSites]; }
      function squigSiteFor(entry) { return allSquigSites().find((s) => s.id === entry.siteId) || findSite(entry.siteId); }

      function describeSquigFailure(err, siteLabel) {
        if (err instanceof SquigFetchError) {
          if (err.kind === 'network') return `${siteLabel} could not be reached, or it does not allow cross-origin requests (CORS). A CORS proxy can be set in the Squig.link tab.`;
          if (err.kind === 'timeout') return `${siteLabel} timed out.`;
          if (err.kind === 'http') return err.status === 404 ? 'that file was not found on the site.' : `${siteLabel} answered ${err.message}.`;
          return err.message;
        }
        return String((err && err.message) || err);
      }

      async function ensureSquigBook(site, force = false) {
        const cached = squigState.books.get(site.id);
        if (cached && !force && !cached.error) return cached;
        let rec;
        try {
          rec = { ...(await loadPhoneBook(site, { proxy: getSquigProxy() })), error: null };
        } catch (err) {
          rec = { entries: [], skipped: 0, error: describeSquigFailure(err, site.label) };
        }
        squigState.books.set(site.id, rec);
        return rec;
      }

      // Fetches every site's phone book, four at a time, so one slow site cannot stall the rest.
      async function loadAllSquigBooks(force = false) {
        if (squigState.loadingAll) return;
        squigState.loadingAll = true;
        const sites = allSquigSites().filter((s) => force || !squigState.books.get(s.id) || squigState.books.get(s.id).error);
        let next = 0;
        const worker = async () => {
          while (next < sites.length) {
            const s = sites[next++];
            await ensureSquigBook(s, true);
            updateSquigStatus();
            renderSquigResults();
          }
        };
        try {
          await Promise.all(Array.from({ length: Math.min(4, sites.length) }, worker));
        } finally {
          squigState.loadingAll = false;
          updateSquigStatus();
          renderSquigResults();
        }
      }

      async function fetchSquigCurve(entry) {
        const site = squigSiteFor(entry);
        if (!site) throw new Error('Unknown Squig.link site.');
        const { channels } = await loadMeasurement(entry, site, { proxy: getSquigProxy() });
        const curve = averageCurvesDb(channels.map((pts) => resampleToGrid(pts, LOG_FREQS)));
        return { curve, channels: channels.length };
      }

      // mode: 'fr' (load the measurement) | 'solve' (load it, then fit EQ to the current target) | 'target'
      async function loadModelFromSquig(entry, mode = 'fr') {
        showToast(`Fetching ${entry.name} from ${entry.source}...`);
        let res;
        try {
          res = await fetchSquigCurve(entry);
        } catch (err) {
          console.error('[Squig] load failed', entry, err);
          showToast(`Could not load ${entry.name}: ${describeSquigFailure(err, entry.source)}`);
          return false;
        }
        const label = `${entry.name} (${entry.source})`;

        if (mode === 'target') {
          setCustomIemTarget(res.curve, label, { k: 'sq', entry });
          showToast(`Set ${entry.name} as target`);
          return true;
        }

        state.customIemCurve = res.curve;
        state.customIemName = label;
        state.selectedIemKey = 'custom';
        state.activeAutoEqEntry = null;
        state.activeSquigEntry = entry;

        const sel = document.getElementById('iemSelect');
        let customOpt = sel.querySelector('option[value="custom"]');
        if (!customOpt) {
          customOpt = document.createElement('option');
          customOpt.value = 'custom';
          sel.prepend(customOpt);
        }
        customOpt.textContent = `Squig: ${label}`;
        sel.value = 'custom';
        document.getElementById('activeIemTitleBadge').textContent = label;
        document.getElementById('btnLoadOfficialAutoEqPeq')?.classList.add('hidden');

        syncWebAudioBiquadNodes();
        updateRigHint();

        if (mode === 'solve') {
          runAutoEqSolverToCurrentTarget();
        } else {
          showToast(`Loaded ${entry.name} (${res.channels > 1 ? 'L/R averaged' : 'single channel'}) from ${entry.source}`);
        }
        return true;
      }

      // ---- Squig.link tab inside the search popover ----
      function updateSquigSiteSelect() {
        const sel = document.getElementById('squigSiteSelect');
        if (!sel) return;
        const prev = sel.value || 'all';
        sel.innerHTML = '<option value="all">All sites</option>';
        allSquigSites().forEach((s) => {
          const o = document.createElement('option');
          o.value = s.id;
          o.textContent = s.label;
          sel.appendChild(o);
        });
        sel.value = Array.from(sel.options).some((o) => o.value === prev) ? prev : 'all';
      }

      function updateSquigStatus() {
        const el = document.getElementById('squigStatus');
        if (!el) return;
        const sites = allSquigSites();
        let ok = 0, entries = 0;
        const failed = [];
        sites.forEach((s) => {
          const b = squigState.books.get(s.id);
          if (!b) return;
          if (b.error) failed.push(`${s.label}: ${b.error}`);
          else { ok++; entries += b.entries.length; }
        });
        const pending = sites.length - ok - failed.length;
        let html = squigState.loadingAll
          ? `Loading sites… ${ok + failed.length}/${sites.length}`
          : `${entries.toLocaleString()} measurements from ${ok} of ${sites.length} sites`;
        if (!squigState.loadingAll && failed.length) {
          html += ` • <button type="button" id="btnSquigRetry" class="text-[#C84B31] font-bold hover:underline cursor-pointer" title="${escapeHtml(failed.join('\n'))}">${failed.length} unreachable, retry</button>`;
        }
        if (!squigState.loadingAll && pending > 0 && ok + failed.length === 0) html = 'Open this tab to load the site list.';
        el.innerHTML = html;
      }

      function renderSquigResults() {
        const box = document.getElementById('squigResultsBox');
        if (!box) return;
        const query = (document.getElementById('squigSearchInput')?.value || '').trim();
        const siteFilter = document.getElementById('squigSiteSelect')?.value || 'all';
        box.innerHTML = '';

        if (!query && siteFilter === 'all') {
          box.innerHTML = '<div class="p-4 text-center text-xs font-semibold text-[#5C5852]">Type a model name to search every loaded site, or pick one site to browse it.</div>';
          return;
        }
        const matches = [];
        for (const [id, book] of squigState.books) {
          if (siteFilter !== 'all' && id !== siteFilter) continue;
          matches.push(...searchEntries(book.entries, query, 50 - matches.length));
          if (matches.length >= 50) break;
        }
        if (matches.length === 0) {
          const loading = squigState.loadingAll ? ' Sites are still loading.' : '';
          box.innerHTML = `<div class="p-4 text-center text-xs font-semibold text-[#5C5852]">No matching measurements.${loading}</div>`;
          return;
        }
        matches.forEach((item) => {
          const row = document.createElement('div');
          row.className = 'px-3 py-2 flex items-center justify-between gap-2 hover:bg-[#F4F0EA] transition';
          const rigLabel = item.rig === 'unknown' ? 'rig not stated' : `${item.rig} rig`;
          row.innerHTML = `
            <div class="min-w-0 flex-1">
              <div class="text-xs font-bold text-[#1E1D1A] truncate">${escapeHtml(item.name)}</div>
              <div class="text-[11px] text-[#5C5852] truncate"><strong class="text-[#2E644C]">${escapeHtml(item.source)}</strong> • <span class="font-mono-num">${escapeHtml(rigLabel)}</span></div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" data-mode="fr" class="px-2.5 py-1 rounded-lg bg-[#C84B31] text-[#FBF9F5] text-[11px] font-bold cursor-pointer">FR Curve</button>
              <button type="button" data-mode="solve" class="px-2 py-1 rounded-lg bg-[#EFEAE1] hover:bg-[#DED8CC] text-[#1E1D1A] text-[11px] font-bold cursor-pointer" title="Load the measurement, then fit EQ bands to the current target with the local solver">AutoEQ</button>
              <button type="button" data-mode="target" class="px-2 py-1 rounded-lg bg-[#1D5B4C] text-[#FBF9F5] text-[11px] font-bold cursor-pointer" title="Use this measurement as the target curve">Target</button>
            </div>`;
          row.querySelectorAll('button[data-mode]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
              e.stopPropagation();
              loadModelFromSquig(item, btn.getAttribute('data-mode'));
              document.getElementById('autoEqPopover')?.classList.add('hidden');
            });
          });
          box.appendChild(row);
        });
      }

      function setSquigTab(tab) {
        squigState.tab = tab;
        const pop = document.getElementById('autoEqPopover');
        if (!pop) return;
        pop.querySelectorAll('[data-pane="autoeq"]').forEach((n) => n.classList.toggle('hidden', tab !== 'autoeq'));
        document.getElementById('squigPanel')?.classList.toggle('hidden', tab !== 'squig');
        const on = 'bg-[#C84B31] text-[#FBF9F5]', off = 'bg-[#F4F0EA] text-[#1E1D1A]';
        [['tabAutoEq', 'autoeq'], ['tabSquig', 'squig']].forEach(([id, t]) => {
          const b = document.getElementById(id);
          if (!b) return;
          (t === tab ? on : off).split(' ').forEach((c) => b.classList.add(c));
          (t === tab ? off : on).split(' ').forEach((c) => b.classList.remove(c));
        });
        if (tab === 'squig') {
          updateSquigSiteSelect();
          updateSquigStatus();
          renderSquigResults();
          if (!squigState.books.size) loadAllSquigBooks();
        }
      }

      function injectSquigUi() {
        const pop = document.getElementById('autoEqPopover');
        if (!pop || document.getElementById('squigPanel')) return;
        const kids = Array.from(pop.children);
        kids.slice(1).forEach((k) => k.setAttribute('data-pane', 'autoeq'));

        const tabs = document.createElement('div');
        tabs.className = 'flex gap-1.5';
        tabs.innerHTML = `
          <button type="button" id="tabAutoEq" class="px-3 py-1 rounded-lg text-xs font-bold cursor-pointer">AutoEq</button>
          <button type="button" id="tabSquig" class="px-3 py-1 rounded-lg text-xs font-bold cursor-pointer">Squig.link</button>`;
        kids[0].insertAdjacentElement('afterend', tabs);

        const inputCls = 'bg-[#F4F0EA] border border-[#DED8CC] rounded-xl px-3 py-2 text-sm font-medium text-[#1E1D1A] focus:outline-none focus:border-[#C84B31]';
        const panel = document.createElement('div');
        panel.id = 'squigPanel';
        panel.className = 'hidden space-y-2.5';
        panel.innerHTML = `
          <div class="flex gap-2">
            <input id="squigSearchInput" type="text" placeholder="Type model (e.g. Blessing, Variations, Chu)..." class="flex-1 min-w-0 ${inputCls}" />
            <select id="squigSiteSelect" class="max-w-[140px] bg-[#F4F0EA] border border-[#DED8CC] rounded-xl px-2.5 py-2 text-xs font-bold text-[#1E1D1A] focus:outline-none"><option value="all">All sites</option></select>
          </div>
          <div id="squigStatus" class="text-[11px] font-semibold text-[#5C5852]"></div>
          <div id="squigResultsBox" class="max-h-60 overflow-y-auto divide-y divide-[#EFEAE1] rounded-xl border border-[#DED8CC] bg-[#FCFBF8]"></div>
          <div class="space-y-1.5 text-[11px] text-[#5C5852]">
            <div class="flex gap-1.5">
              <input id="squigAddSiteInput" type="text" placeholder="Add a site: https://name.squig.link" class="flex-1 min-w-0 ${inputCls} !py-1.5 !text-xs" />
              <button type="button" id="btnSquigAddSite" class="px-2.5 py-1 rounded-lg bg-[#EFEAE1] hover:bg-[#DED8CC] text-[#1E1D1A] text-[11px] font-bold cursor-pointer">Add</button>
            </div>
            <details>
              <summary class="cursor-pointer font-bold">CORS proxy (optional)</summary>
              <div class="flex gap-1.5 pt-1.5">
                <input id="squigProxyInput" type="text" placeholder="https://your-proxy.example/?u={url}" class="flex-1 min-w-0 ${inputCls} !py-1.5 !text-xs" />
                <button type="button" id="btnSquigSaveProxy" class="px-2.5 py-1 rounded-lg bg-[#EFEAE1] hover:bg-[#DED8CC] text-[#1E1D1A] text-[11px] font-bold cursor-pointer">Save</button>
              </div>
              <p class="pt-1">Only needed if a site blocks cross-origin requests. Requests then go through the proxy you choose.</p>
            </details>
            <p>Each site's measurements belong to its reviewer; check their terms before redistributing. Rigs differ between sites, so compare like with like.</p>
          </div>`;
        pop.appendChild(panel);

        document.getElementById('squigProxyInput').value = getSquigProxy();
        document.getElementById('tabAutoEq').addEventListener('click', () => setSquigTab('autoeq'));
        document.getElementById('tabSquig').addEventListener('click', () => setSquigTab('squig'));

        let t = null;
        document.getElementById('squigSearchInput').addEventListener('input', () => {
          clearTimeout(t);
          t = setTimeout(renderSquigResults, 120);
        });
        document.getElementById('squigSiteSelect').addEventListener('change', async (e) => {
          const site = allSquigSites().find((s) => s.id === e.target.value);
          if (site && (!squigState.books.get(site.id) || squigState.books.get(site.id).error)) {
            await ensureSquigBook(site, true);
            updateSquigStatus();
          }
          renderSquigResults();
        });
        document.getElementById('squigStatus').addEventListener('click', (e) => {
          if (e.target && e.target.id === 'btnSquigRetry') loadAllSquigBooks(false);
        });
        document.getElementById('btnSquigAddSite').addEventListener('click', async () => {
          const input = document.getElementById('squigAddSiteInput');
          const site = makeCustomSite(input.value);
          if (!site) { showToast('Enter an https:// address of a squig.link-style site.'); return; }
          if (!allSquigSites().some((s) => s.id === site.id)) squigState.customSites.push(site);
          input.value = '';
          updateSquigSiteSelect();
          document.getElementById('squigSiteSelect').value = site.id;
          const rec = await ensureSquigBook(site, true);
          updateSquigStatus();
          renderSquigResults();
          showToast(rec.error ? `${site.label}: ${rec.error}` : `Added ${site.label} (${rec.entries.length} measurements)`);
        });
        document.getElementById('btnSquigSaveProxy').addEventListener('click', () => {
          const v = document.getElementById('squigProxyInput').value.trim();
          if (v && !/^https:\/\//i.test(v)) { showToast('The proxy must start with https://'); return; }
          try { if (v) localStorage.setItem(SQUIG_PROXY_KEY, v); else localStorage.removeItem(SQUIG_PROXY_KEY); } catch (_) {}
          showToast(v ? 'Proxy saved. Use "retry" to reload sites.' : 'Proxy cleared.');
        });

        setSquigTab('autoeq');
      }

      // A shared link can carry a custom (AutoEq / Squig.link) target. Re-fetch it, then re-apply the
      // sender's tilt and bass shelf, which loading a target resets.
      async function restoreSharedTarget(ta, tl, bs) {
        let kind = null, entry = null;
        if (Array.isArray(ta) && ta[0] === 'ae' && typeof ta[2] === 'string') {
          kind = 'ae';
          entry = { name: String(ta[1] || '').slice(0, 120), relPath: ta[2], source: String(ta[3] || 'AutoEq').slice(0, 60), rig: String(ta[4] || 'in-ear').slice(0, 40) };
        } else if (Array.isArray(ta) && ta[0] === 'sq') {
          kind = 'sq';
          entry = entryFromShareTuple(ta.slice(1));
        }
        if (!entry) {
          showToast('This link used a custom target that cannot be restored. Using the default target instead.');
          state.targetCurveKey = DEFAULT_TARGET_KEY;
          state.targetTiltDbPerOct = 0;
          state.targetBassShelfDb = 0;
          syncAllUiControlsFromState();
          syncWebAudioBiquadNodes();
          return;
        }
        if (kind === 'ae') await loadModelFromAutoEqGitHub(entry, false, true);
        else await loadModelFromSquig(entry, 'target');
        if (state.targetCurveKey === 'iem:custom') {
          if (Number.isFinite(tl)) state.targetTiltDbPerOct = Math.max(-1.8, Math.min(1.0, Number(tl)));
          if (Number.isFinite(bs)) state.targetBassShelfDb = Math.max(0, Math.min(12, Number(bs)));
          syncTargetSlidersUi();
          syncWebAudioBiquadNodes();
        }
      }

      // ====================================================================
      // 5. MATHEMATICAL BIQUAD TRANSFER FUNCTION & NORMALIZATION
      // ====================================================================
      function freqToNormX(f) {
        const clamped = Math.max(MIN_FREQ, Math.min(MAX_FREQ, f));
        return (Math.log10(clamped) - MIN_LOG_F) / (MAX_LOG_F - MIN_LOG_F);
      }

      function normXToFreq(normX) {
        const clamped = Math.max(0, Math.min(1, normX));
        return Math.pow(10, MIN_LOG_F + clamped * (MAX_LOG_F - MIN_LOG_F));
      }

      // Left Y-Axis: Relative dB [-20 to +20 dB] (anchored at 0 dB = 60 dB SPL)
      function relDbToNormY(relDb) {
        const clamped = Math.max(-20, Math.min(20, relDb));
        return 0.5 - clamped / 40;
      }

      function normYToRelDb(normY) {
        const clamped = Math.max(0, Math.min(1, normY));
        return (0.5 - clamped) * 40;
      }

      // Right Y-Axis: Full-Scale Live FFT [-90 dBFS at bottom to 0 dBFS at top]
      function dbfsToNormY(dbfs) {
        const clamped = Math.max(-90, Math.min(0, dbfs));
        return 1.0 - (clamped + 90) / 90;
      }

      function normYToDbfs(normY) {
        const clamped = Math.max(0, Math.min(1, normY));
        return -clamped * 90;
      }

      // ====================================================================
      // BIQUAD MATH: single source of truth for the graph, the audio engine,
      // the AutoEQ solver and the curve cache.
      //   peaking          : RBJ, linear Q (same as BiquadFilterNode)
      //   lowshelf/highshelf: RBJ shelf in Q form, alpha = sin(w0) / (2Q)
      //                      (Q = 1/sqrt(2) is identical to the node's fixed S = 1 shelf)
      //   lowpass/highpass : RBJ, LINEAR Q (the native node wants dB; see linearQToNodeDb)
      // ====================================================================
      const GAIN_LIMIT_DB = 40; // sanity bound only (DSP safety); see BAND_GAIN_LIMIT_DB for the real limit

      // True while the audio engine really applies shelf Q (AudioWorklet engine).
      // False only if we had to fall back to the native BiquadFilterNode, whose shelves
      // have a fixed slope and ignore Q. The graph follows whichever engine is live.
      let engineHonorsShelfQ = true;

      function clampQ(q) {
        return Math.max(0.1, Math.min(18.0, q));
      }

      // BiquadFilterNode reads Q as dB for lowpass/highpass: alpha = sin(w0) / (2 * 10^(Q/20)).
      function linearQToNodeDb(q) {
        return 20 * Math.log10(clampQ(q));
      }


      // cos(w) and cos(2w) for a frequency grid. |H|^2 only needs these two
      // (sin terms cancel), so there are two tables per sample rate, not four.
      function buildTrigTable(freqArray, sr) {
        const n = freqArray.length;
        const cosW = new Float64Array(n);
        const cos2W = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const w = (2 * Math.PI * freqArray[i]) / sr;
          cosW[i] = Math.cos(w);
          cos2W[i] = Math.cos(2 * w);
        }
        return { cosW, cos2W };
      }

      const gridTrigCache = new Map();
      function getGridTrig(sr) {
        let tbl = gridTrigCache.get(sr);
        if (!tbl) {
          tbl = buildTrigTable(LOG_FREQS, sr);
          gridTrigCache.set(sr, tbl);
        }
        return tbl;
      }

      function writeBandMagnitudeDb(outDb, band, sr, tbl) {
        const c = computeBiquadCoeffs(band.filterType, band.frequency, band.gain, band.Q, sr, !engineHonorsShelfQ);
        const b0 = c[0], b1 = c[1], b2 = c[2], a1 = c[3], a2 = c[4];
        // |b0 + b1 z^-1 + b2 z^-2|^2 = b0^2+b1^2+b2^2 + 2(b0 b1 + b1 b2) cos w + 2 b0 b2 cos 2w
        const n0 = b0 * b0 + b1 * b1 + b2 * b2;
        const n1 = 2 * (b0 * b1 + b1 * b2);
        const n2 = 2 * b0 * b2;
        const d0 = 1 + a1 * a1 + a2 * a2;
        const d1 = 2 * (a1 + a1 * a2);
        const d2 = 2 * a2;
        const cosW = tbl.cosW;
        const cos2W = tbl.cos2W;
        for (let i = 0; i < outDb.length; i++) {
          const num = n0 + n1 * cosW[i] + n2 * cos2W[i];
          const den = d0 + d1 * cosW[i] + d2 * cos2W[i];
          outDb[i] = 10 * Math.log10(Math.max(1e-8, num / Math.max(1e-12, den)));
        }
        return outDb;
      }

      // Per-band curve cache. A WeakMap keeps the cache out of the band objects, which get
      // JSON-cloned for undo. The returned array is shared: callers must treat it as read-only.
      const bandCurveCache = new WeakMap();
      function getBandCurveDb(band, sr) {
        const fixed = !engineHonorsShelfQ;
        let e = bandCurveCache.get(band);
        if (e && e.type === band.filterType && e.f === band.frequency && e.g === band.gain &&
            e.q === band.Q && e.sr === sr && e.fixed === fixed) {
          return e.curve;
        }
        if (!e) {
          e = { curve: new Float32Array(NUM_FREQ_POINTS) };
          bandCurveCache.set(band, e);
        }
        writeBandMagnitudeDb(e.curve, band, sr, getGridTrig(sr));
        e.type = band.filterType;
        e.f = band.frequency;
        e.g = band.gain;
        e.q = band.Q;
        e.sr = sr;
        e.fixed = fixed;
        return e.curve;
      }

      // Uncached, allocating variant with the original signature (disabled band -> flat 0 dB).
      function computeBandMagnitudeDb(band, freqArray, sampleRate = 48000) {
        const outDb = new Float32Array(freqArray.length);
        if (!band.enabled) return outDb;
        const tbl = freqArray === LOG_FREQS ? getGridTrig(sampleRate) : buildTrigTable(freqArray, sampleRate);
        return writeBandMagnitudeDb(outDb, band, sampleRate, tbl);
      }

      function currentSampleRate() {
        return audioCtx ? audioCtx.sampleRate : 48000;
      }

      function recomputeAcousticCurves() {
        requestRedraw();
        let normIdx = 0;
        let minDiff = Infinity;
        for (let i = 0; i < NUM_FREQ_POINTS; i++) {
          const d = Math.abs(LOG_FREQS[i] - state.normFreqHz);
          if (d < minDiff) {
            minDiff = d;
            normIdx = i;
          }
        }

        // 1. Stock IEM Curve normalized at normFreqHz
        if (state.selectedIemKey === 'custom' && state.customIemCurve) {
          const refVal = state.customIemCurve[normIdx];
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            stockIemSplArray[i] = state.customIemCurve[i] - refVal;
          }
        } else {
          const profile = BUILTIN_IEM_PROFILES[state.selectedIemKey] || BUILTIN_IEM_PROFILES.simgot_em6l;
          const refVal = profile.evalDb(LOG_FREQS[normIdx]);
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            stockIemSplArray[i] = profile.evalDb(LOG_FREQS[i]) - refVal;
          }
        }

        // 2. Target Curve (built-in target OR an IEM used as target), normalized at normFreqHz
        if (state.targetCurveKey === 'none') {
          targetSplArray.fill(0);
        } else if (isIemTarget(state.targetCurveKey)) {
          const refTarget = evalIemTargetRaw(normIdx);
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            targetSplArray[i] = evalIemTargetRaw(i) - refTarget;
          }
        } else {
          const refTarget = evaluateRawTargetDb(
            state.targetCurveKey,
            LOG_FREQS[normIdx],
            state.targetTiltDbPerOct,
            state.targetBassShelfDb
          );
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            targetSplArray[i] =
              evaluateRawTargetDb(
                state.targetCurveKey,
                LOG_FREQS[i],
                state.targetTiltDbPerOct,
                state.targetBassShelfDb
              ) - refTarget;
          }
        }

        // 3. Composite EQ Filter Transfer Curve
        compositeEqDbArray.fill(0);
        const sr = audioCtx ? audioCtx.sampleRate : 48000;
        state.bands.forEach((band) => {
          if (!band.enabled) return;
          const bDb = getBandCurveDb(band, sr);
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            compositeEqDbArray[i] += bDb[i];
          }
        });

        // 4. Auto-Preamp Anti-Clipping Headroom
        if (state.autoPreamp) {
          let maxPeak = 0;
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            if (compositeEqDbArray[i] > maxPeak) maxPeak = compositeEqDbArray[i];
          }
          state.preampDb = maxPeak > 0.1 ? Number((-(maxPeak + 0.3)).toFixed(1)) : 0.0;
          const slider = document.getElementById('preampSlider');
          const readout = document.getElementById('preampReadout');
          if (slider) slider.value = state.preampDb;
          if (readout) readout.textContent = `${state.preampDb > 0 ? '+' : ''}${state.preampDb.toFixed(1)} dB`;
        }
      }

      // ====================================================================
      // 6. WEB AUDIO API DSP ENGINE & FULL-RANGE FLOAT FFT ANALYSER
      // ====================================================================
      let audioCtx = null;
      let audioBuffer = null;
      let sourceNode = null;
      let preampGainNode = null;
      let biquadNodePool = [];
      let eqWorkletNode = null;          // AudioWorklet EQ engine (null while on the native fallback)
      let eqWorkletInitStarted = false;
      let preAnalyser = null;
      let postAnalyser = null;
      let pauseOffset = 0;
      // Playback anchor: buffer position `anchorPos` was playing at audioCtx time `anchorCtxTime`
      let anchorPos = 0;
      let anchorCtxTime = 0;
      // A-B loop (seconds into the current buffer)
      const abLoop = { a: null, b: null, enabled: false };

      let floatFftPre = null;
      let floatFftPost = null;

      function ensureAudioEngine() {
        if (!audioCtx) {
          const AudioContextClass = window.AudioContext || window.webkitAudioContext;
          audioCtx = new AudioContextClass();

          preAnalyser = audioCtx.createAnalyser();
          preAnalyser.fftSize = 8192;
          preAnalyser.smoothingTimeConstant = 0.82;

          postAnalyser = audioCtx.createAnalyser();
          postAnalyser.fftSize = 8192;
          postAnalyser.smoothingTimeConstant = 0.82;

          floatFftPre = new Float32Array(preAnalyser.frequencyBinCount);
          floatFftPost = new Float32Array(postAnalyser.frequencyBinCount);

          preampGainNode = audioCtx.createGain();

          biquadNodePool = [];
          for (let i = 0; i < 10; i++) {
            const fNode = audioCtx.createBiquadFilter();
            fNode.type = 'peaking';
            fNode.frequency.value = 1000;
            fNode.gain.value = 0;
            fNode.Q.value = 1.0;
            biquadNodePool.push(fNode);
          }

          preAnalyser.connect(preampGainNode);
          let prev = preampGainNode;
          for (let i = 0; i < biquadNodePool.length; i++) {
            prev.connect(biquadNodePool[i]);
            prev = biquadNodePool[i];
          }
          prev.connect(postAnalyser);
          postAnalyser.connect(audioCtx.destination);

          audioBuffer = createSynthesizedAudioBuffer(audioCtx, 'synth');
          state.duration = audioBuffer.duration;
          state.ltasBands = computeBufferLTAS(audioBuffer);
          updateTransportDurationUi();
          renderTelemetryMatrix();
          syncWebAudioBiquadNodes();
          initEqWorklet();
          renderGeneratedAudioMetadataUi('Generated audio \u00b7 Reference groove');
        }

        if (audioCtx.state === 'suspended') {
          audioCtx.resume();
        }
        return audioCtx;
      }

      function buildEqWorkletParams() {
        const list = [];
        for (let i = 0; i < EQ_MAX_BANDS; i++) {
          const b = state.bands[i];
          list.push(b ? {
            t: b.filterType,
            a: !!(b.enabled && state.isEqActive),
            f: Math.max(20, Math.min(20000, b.frequency)),
            g: Math.max(-GAIN_LIMIT_DB, Math.min(GAIN_LIMIT_DB, b.gain)),
            q: clampQ(b.Q)
          } : null);
        }
        return list;
      }

      function syncWebAudioBiquadNodes() {
        requestRedraw();
        recomputeAcousticCurves();
        renderAutoEqHeadroomNotice();
        updateApoPreviewUi();
        updateActiveBandPillUi();
        renderTelemetryMatrix();
        scheduleSaveSession();

        if (!audioCtx || !preampGainNode || biquadNodePool.length === 0) return;
        const now = audioCtx.currentTime;
        const tau = 0.016;

        const linearPreamp = state.isEqActive ? Math.pow(10, state.preampDb / 20) : 1.0;
        preampGainNode.gain.setTargetAtTime(linearPreamp, now, tau);

        // AudioWorklet engine: runs computeBiquadCoeffs, the same math the graph plots.
        if (eqWorkletNode) {
          eqWorkletNode.port.postMessage({ bands: buildEqWorkletParams() });
          return;
        }

        // Fallback engine: native BiquadFilterNode chain.
        for (let i = 0; i < biquadNodePool.length; i++) {
          const node = biquadNodePool[i];
          const band = state.bands[i];
          if (band && band.enabled && state.isEqActive) {
            const isPass = band.filterType === 'lowpass' || band.filterType === 'highpass';
            if (node.type !== band.filterType) node.type = band.filterType;
            node.frequency.setTargetAtTime(Math.max(20, Math.min(20000, band.frequency)), now, tau);
            // Native LP/HP read Q in dB; convert so the node matches the linear-Q graph.
            node.Q.setTargetAtTime(isPass ? linearQToNodeDb(band.Q) : clampQ(band.Q), now, tau);
            node.gain.setTargetAtTime(Math.max(-GAIN_LIMIT_DB, Math.min(GAIN_LIMIT_DB, band.gain)), now, tau);
          } else {
            node.type = 'peaking';
            if (band) {
              node.frequency.setTargetAtTime(Math.max(20, Math.min(20000, band.frequency)), now, tau);
              node.Q.setTargetAtTime(clampQ(band.Q), now, tau);
            }
            node.gain.setTargetAtTime(0, now, tau);
          }
        }
      }


      function useNativeBiquadFallback(reason) {
        // Route back through the native BiquadFilterNode chain. The graph then plots the fixed
        // shelf slope those nodes actually apply, so it still matches what you hear.
        if (eqWorkletNode) {
          try { preampGainNode.disconnect(eqWorkletNode); } catch (e) { /* already detached */ }
          try { eqWorkletNode.disconnect(); } catch (e) { /* already detached */ }
          eqWorkletNode.onprocessorerror = null;
          eqWorkletNode = null;
          try {
            preampGainNode.connect(biquadNodePool[0]);
            biquadNodePool[biquadNodePool.length - 1].connect(postAnalyser);
          } catch (e) { /* ignore */ }
        }
        engineHonorsShelfQ = false;
        console.warn('SonaDSP: using native BiquadFilterNode fallback (' + reason + ')');
        syncWebAudioBiquadNodes();
        showToast('Preview uses the browser\u2019s built-in filters: shelf Q is not applied to the sound (the graph shows the fixed shelf slope).');
      }

      function initEqWorklet() {
        if (eqWorkletInitStarted || !audioCtx) return;
        eqWorkletInitStarted = true;

        if (!audioCtx.audioWorklet || typeof AudioWorkletNode === 'undefined' ||
            typeof Blob === 'undefined' || !window.URL || !URL.createObjectURL) {
          useNativeBiquadFallback('AudioWorklet unavailable');
          return;
        }

        let url = null;
        try {
          const src = buildWorkletSource();
          url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
        } catch (err) {
          useNativeBiquadFallback('could not build worklet module');
          return;
        }

        audioCtx.audioWorklet.addModule(url).then(() => {
          URL.revokeObjectURL(url);
          const node = new AudioWorkletNode(audioCtx, 'sona-eq', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers',
            processorOptions: { bands: buildEqWorkletParams() }
          });
          node.onprocessorerror = () => useNativeBiquadFallback('worklet processor error');

          // Swap the native chain out for the worklet in one step.
          try { preampGainNode.disconnect(biquadNodePool[0]); } catch (e) { /* ignore */ }
          try { biquadNodePool[biquadNodePool.length - 1].disconnect(postAnalyser); } catch (e) { /* ignore */ }
          preampGainNode.connect(node);
          node.connect(postAnalyser);
          eqWorkletNode = node;
          engineHonorsShelfQ = true;
          syncWebAudioBiquadNodes();
        }).catch((err) => {
          if (url) URL.revokeObjectURL(url);
          useNativeBiquadFallback(err && err.message ? err.message : 'worklet load failed');
        });
      }

      function createSynthesizedAudioBuffer(ctx, mode) {
        const sr = ctx.sampleRate;
        const duration = 8.0;
        const len = Math.floor(sr * duration);
        const buf = ctx.createBuffer(2, len, sr);
        const left = buf.getChannelData(0);
        const right = buf.getChannelData(1);

        if (mode === 'pink') {
          let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
          for (let i = 0; i < len; i++) {
            const white = Math.random() * 2 - 1;
            b0 = 0.99886 * b0 + white * 0.0555179;
            b1 = 0.99332 * b1 + white * 0.0750759;
            b2 = 0.96900 * b2 + white * 0.1538520;
            b3 = 0.86650 * b3 + white * 0.3104856;
            b4 = 0.55000 * b4 + white * 0.5329522;
            b5 = -0.7616 * b5 - white * 0.0168980;
            const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.075;
            b6 = white * 0.115926;
            left[i] = Math.max(-0.95, Math.min(0.95, pink));
            right[i] = Math.max(-0.95, Math.min(0.95, pink * 0.98 + (Math.random() * 2 - 1) * 0.01));
          }
          return buf;
        }

        const progressions = [
          [55.0, 110.0, 220.0, 277.18, 329.63, 440.0, 659.25],
          [43.65, 87.31, 174.61, 220.0, 261.63, 349.23, 523.25],
          [49.0, 98.0, 196.0, 246.94, 293.66, 392.0, 587.33],
          [41.2, 82.41, 164.81, 207.65, 246.94, 329.63, 659.25]
        ];

        for (let i = 0; i < len; i++) {
          const t = i / sr;
          const chord = progressions[Math.floor((t / 2.0) % progressions.length)];
          const beat = t % 0.5;
          const sixteenth = t % 0.125;

          const kickPitch = 46 + 115 * Math.exp(-beat * 30);
          const kick = Math.sin(2 * Math.PI * kickPitch * beat) * Math.exp(-beat * 8.0) * 0.42;

          let padL = 0, padR = 0;
          for (let n = 0; n < chord.length; n++) {
            const f = chord[n];
            const sig =
              Math.sin(2 * Math.PI * f * t) +
              0.55 * Math.sin(2 * Math.PI * f * 2 * t + 0.2) +
              0.32 * Math.sin(2 * Math.PI * f * 3 * t) +
              0.18 * Math.sin(2 * Math.PI * f * 5 * t) +
              0.10 * Math.sin(2 * Math.PI * f * 8 * t);
            const w = n === 0 ? 0.22 : 0.08;
            padL += sig * w * (n % 2 === 0 ? 1.0 : 0.82);
            padR += sig * w * (n % 2 === 1 ? 1.0 : 0.82);
          }

          const pluckEnv = Math.exp(-(t % 0.25) * 18);
          const pluck = (Math.sin(2 * Math.PI * 2200 * t) + 0.6 * Math.sin(2 * Math.PI * 4400 * t)) * pluckEnv * 0.08;

          const hatEnv = Math.exp(-sixteenth * 42);
          const hat = (Math.random() * 2 - 1) * hatEnv * 0.22;

          left[i] = Math.max(-0.96, Math.min(0.96, kick + padL + pluck + hat));
          right[i] = Math.max(-0.96, Math.min(0.96, kick + padR + pluck * 0.9 + hat * 0.92));
        }

        return buf;
      }

      function computeBufferLTAS(buf) {
        const ch = buf.getChannelData(0);
        const sr = buf.sampleRate;
        const winSize = 1024;
        const numWins = Math.min(20, Math.max(1, Math.floor(ch.length / winSize)));
        const step = Math.floor((ch.length - winSize) / Math.max(1, numWins));
        const energies = new Float64Array(ISO_OCTAVES.length);

        for (let b = 0; b < ISO_OCTAVES.length; b++) {
          const fc = ISO_OCTAVES[b].freq;
          let sumP = 0;
          for (let w = 0; w < numWins; w++) {
            const offset = w * step;
            const omega = (2 * Math.PI * Math.min(fc, sr * 0.46)) / sr;
            const coeff = 2 * Math.cos(omega);
            let s1 = 0, s2 = 0;
            for (let n = 0; n < winSize; n++) {
              const hann = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (winSize - 1)));
              const s0 = ch[offset + n] * hann + coeff * s1 - s2;
              s2 = s1;
              s1 = s0;
            }
            const p = s1 * s1 + s2 * s2 - coeff * s1 * s2;
            sumP += Math.max(0, p) / (winSize * winSize);
          }
          energies[b] = 10 * Math.log10(Math.max(1e-9, sumP / numWins));
        }

        const maxE = Math.max(...energies);
        return ISO_OCTAVES.map((oct, i) => ({
          ...oct,
          db: Number(Math.max(-24, Math.min(0, energies[i] - maxE)).toFixed(1))
        }));
      }

      function stopAudioPlayback() {
        if (sourceNode) {
          try {
            sourceNode.onended = null;
            sourceNode.stop();
            sourceNode.disconnect();
          } catch (_) {}
          sourceNode = null;
        }
      }

      // Effective loop region: the A-B region when active, otherwise the whole buffer.
      function getLoopRegion() {
        const dur = audioBuffer ? audioBuffer.duration : 0;
        if (abLoop.enabled && abLoop.a !== null && abLoop.b !== null && abLoop.b > abLoop.a) {
          return { start: abLoop.a, end: Math.min(abLoop.b, dur), active: true };
        }
        return { start: 0, end: dur, active: false };
      }

      // Current playhead position in seconds (accounts for A-B looping).
      function getPlaybackPosition() {
        if (!audioCtx || !audioBuffer || !state.isPlaying) return pauseOffset;
        const r = getLoopRegion();
        let pos = anchorPos + (audioCtx.currentTime - anchorCtxTime);
        const span = r.end - r.start;
        if (span > 0 && pos >= r.end) pos = r.start + ((pos - r.start) % span);
        return pos;
      }

      function startAudioPlayback(offsetSec = 0) {
        const ctx = ensureAudioEngine();
        if (!audioBuffer) return;

        stopAudioPlayback();
        const r = getLoopRegion();
        const src = ctx.createBufferSource();
        src.buffer = audioBuffer;
        src.loop = true;
        src.loopStart = r.start;
        src.loopEnd = r.end;
        src.connect(preAnalyser);

        let safeOffset = offsetSec % audioBuffer.duration;
        if (r.active && safeOffset >= r.end) safeOffset = r.start;
        src.start(0, safeOffset);
        anchorPos = safeOffset;
        anchorCtxTime = ctx.currentTime;
        pauseOffset = safeOffset;
        sourceNode = src;
        state.isPlaying = true;
        updatePlayButtonUi();
      }

      function togglePlayPause() {
        ensureAudioEngine();
        if (state.isPlaying) {
          pauseOffset = getPlaybackPosition();
          stopAudioPlayback();
          state.isPlaying = false;
          updatePlayButtonUi();
        } else {
          startAudioPlayback(pauseOffset);
        }
      }

      // ---------------- A-B loop controls ----------------
      const LOOP_BTN_OFF = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#FBF9F5] text-[#5C5852] hover:text-[#1E1D1A] border border-[#DED8CC] transition cursor-pointer';
      const LOOP_BTN_SET = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#C97026] text-[#FBF9F5] border border-[#A85A1A] transition cursor-pointer';
      const LOOP_TOGGLE_BASE = 'flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition cursor-pointer ';
      const LOOP_TOGGLE_ON = LOOP_TOGGLE_BASE + 'bg-[#2E644C] text-[#FBF9F5] border-[#214B38]';
      const LOOP_TOGGLE_OFF = LOOP_TOGGLE_BASE + 'bg-[#FBF9F5] text-[#5C5852] hover:text-[#1E1D1A] border-[#DED8CC]';
      const LOOP_CLEAR_BASE = 'px-2 py-1.5 rounded-lg text-xs font-bold bg-[#FBF9F5] text-[#5C5852] hover:text-[#C84B31] border border-[#DED8CC] transition cursor-pointer';

      function formatTimeFine(sec) {
        if (sec === null || !Number.isFinite(sec) || sec < 0) return '--:--';
        const m = Math.floor(sec / 60);
        const s = sec - m * 60;
        return `${m}:${s.toFixed(1).padStart(4, '0')}`;
      }

      function updateAbLoopUi() {
        const btnA = document.getElementById('btnLoopA');
        const btnB = document.getElementById('btnLoopB');
        const btnT = document.getElementById('btnLoopToggle');
        const btnC = document.getElementById('btnLoopClear');
        const readout = document.getElementById('loopReadout');
        const seekEl = document.getElementById('seekSlider');
        if (!btnA || !btnB || !btnT || !btnC || !readout) return;

        const hasA = abLoop.a !== null;
        const hasB = abLoop.b !== null;
        const hasRegion = hasA && hasB;

        btnA.className = hasA ? LOOP_BTN_SET : LOOP_BTN_OFF;
        btnB.className = hasB ? LOOP_BTN_SET : LOOP_BTN_OFF;
        btnT.className = (abLoop.enabled && hasRegion ? LOOP_TOGGLE_ON : LOOP_TOGGLE_OFF) + (hasRegion ? '' : ' opacity-50');
        btnC.className = LOOP_CLEAR_BASE + (hasA || hasB ? '' : ' opacity-50');

        if (hasA || hasB) {
          readout.classList.remove('hidden');
          readout.textContent = `${formatTimeFine(abLoop.a)} \u2192 ${formatTimeFine(abLoop.b)}`;
        } else {
          readout.classList.add('hidden');
        }

        // Paint the loop region on the seek bar
        if (seekEl) {
          const dur = audioBuffer ? audioBuffer.duration : state.duration || 1;
          const pct = (t) => `${Math.max(0, Math.min(100, (t / dur) * 100)).toFixed(2)}%`;
          let from = 0;
          let to = 0;
          if (hasRegion) {
            from = abLoop.a;
            to = abLoop.b;
          } else if (hasA) {
            from = abLoop.a;
            to = abLoop.a + dur * 0.015;
          } else if (hasB) {
            from = Math.max(0, abLoop.b - dur * 0.015);
            to = abLoop.b;
          }
          seekEl.style.setProperty('--loop-a', pct(from));
          seekEl.style.setProperty('--loop-b', pct(to));
          seekEl.style.setProperty('--loop-color', hasA || hasB ? (abLoop.enabled || !hasRegion ? '#C97026' : '#E3C3A3') : 'transparent');
        }
      }

      // Applies a change to the loop settings without interrupting playback unless the
      // playhead ends up outside the new loop region (then it jumps to A).
      function mutateLoop(mutator) {
        const wasPlaying = state.isPlaying && !!sourceNode;
        const pos = getPlaybackPosition(); // position under the *old* loop settings
        mutator();
        const r = getLoopRegion();

        let target = pos;
        if (r.active && (pos < r.start || pos >= r.end)) target = r.start;

        if (wasPlaying) {
          if (target !== pos) {
            startAudioPlayback(target);
          } else {
            sourceNode.loopStart = r.start;
            sourceNode.loopEnd = r.end;
            anchorPos = pos;
            anchorCtxTime = audioCtx.currentTime;
          }
        } else {
          pauseOffset = target;
          const seekEl = document.getElementById('seekSlider');
          if (seekEl) seekEl.value = target;
          document.getElementById('timeCurrent').textContent = formatTime(target);
        }
        updateAbLoopUi();
      }

      function setLoopPoint(which) {
        ensureAudioEngine();
        const pos = getPlaybackPosition();
        let a = abLoop.a;
        let b = abLoop.b;
        if (which === 'a') a = pos;
        else b = pos;

        if (a !== null && b !== null) {
          if (a > b) [a, b] = [b, a];
          if (b - a < 0.05) {
            showToast('Loop too short \u2014 move the playhead and try again');
            return;
          }
        }

        mutateLoop(() => {
          abLoop.a = a;
          abLoop.b = b;
          if (a !== null && b !== null) abLoop.enabled = true;
        });

        if (a !== null && b !== null) {
          showToast(`Looping ${formatTimeFine(a)} \u2192 ${formatTimeFine(b)}`);
        } else {
          showToast(which === 'a' ? 'Loop start (A) set \u2014 now set B' : 'Loop end (B) set \u2014 now set A');
        }
      }

      function toggleLoop() {
        if (abLoop.a === null || abLoop.b === null) {
          showToast('Set both A and B first');
          return;
        }
        mutateLoop(() => {
          abLoop.enabled = !abLoop.enabled;
        });
        showToast(abLoop.enabled ? 'A-B loop on' : 'A-B loop off');
      }

      function clearLoop() {
        if (abLoop.a === null && abLoop.b === null) return;
        mutateLoop(() => {
          abLoop.a = null;
          abLoop.b = null;
          abLoop.enabled = false;
        });
        showToast('A-B loop cleared');
      }

      // Used when the audio source changes: positions no longer mean anything.
      function resetAbLoop() {
        abLoop.a = null;
        abLoop.b = null;
        abLoop.enabled = false;
        updateAbLoopUi();
      }

      // ====================================================================

      // AUDIO FILE METADATA (container header parsing)

      // decodeAudioData() cannot tell us the source format: it always resamples to the

      // AudioContext rate and returns 32-bit float, and it DETACHES the ArrayBuffer you pass

      // in. So the header has to be read from the raw bytes BEFORE decoding.
      function setMetaText(id, text) {

        const el = document.getElementById(id);

        if (el) el.textContent = text;

      }



      function renderAudioMetadataUi(m) {

        setMetaText('metaFormat', m.format);

        setMetaText('metaSourceRate', m.sourceRate);

        setMetaText('metaBitDepth', m.bitDepth);

        setMetaText('metaBitrate', m.bitrate);

        setMetaText('metaChannels', m.channels);

        setMetaText('metaAudioNote', m.note || '');

        updatePlaybackRateMetaUi();

      }



      function updatePlaybackRateMetaUi() {

        setMetaText('metaPlaybackRate', audioCtx ? `${formatHz(audioCtx.sampleRate)} (AudioContext)` : 'Start playback to initialize');

      }



      // Built-in sources (reference groove / pink noise): there is no file, so nothing to parse.

      function renderGeneratedAudioMetadataUi(label) {

        renderAudioMetadataUi({

          format: label || 'Generated audio',

          sourceRate: audioCtx ? `${formatHz(audioCtx.sampleRate)} (generated)` : 'Unavailable',

          bitDepth: '32-bit float (generated)',

          bitrate: 'N/A (generated)',

          channels: 'Stereo',

          note: ''

        });

      }




      // ---------------- Audio file loading (file picker + drag & drop) ----------------
      let audioLoadSeq = 0; // guards against two quick drops finishing out of order

      async function loadAudioFile(file) {
        const ctx = ensureAudioEngine();
        const seq = ++audioLoadSeq;
        showToast(`Loading ${file.name}...`);
        try {
          const ab = await file.arrayBuffer();
          // Read the container header BEFORE decoding: decodeAudioData() detaches `ab`, and it
          // also hides the source rate (it resamples to the AudioContext rate) and bit depth.
          const info = parseAudioContainerInfo(ab, file.name);
          const decoded = await ctx.decodeAudioData(ab);
          if (seq !== audioLoadSeq) return; // a newer file was loaded while this one decoded
          audioBuffer = decoded;
          resetAbLoop();
          state.audioSourceType = 'file';
          state.fileName = file.name;
          state.duration = decoded.duration;
          state.ltasBands = computeBufferLTAS(decoded);
          document.getElementById('audioSourceLabel').textContent = file.name;
          document.getElementById('ltasStatusText').textContent = `LTAS: ${file.name.slice(0, 18)}`;
          document.getElementById('btnSourceSynth').className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#FBF9F5] text-[#5C5852] hover:text-[#1E1D1A] border border-[#DED8CC] transition cursor-pointer';
          document.getElementById('btnSourcePink').className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#FBF9F5] text-[#5C5852] hover:text-[#1E1D1A] border border-[#DED8CC] transition cursor-pointer';
          updateTransportDurationUi();
          renderAudioMetadataUi(describeAudioMetadata(info, decoded, file.size, ctx.sampleRate));
          startAudioPlayback(0);
          showToast(`Loaded ${file.name}`);
        } catch (err) {
          if (seq !== audioLoadSeq) return;
          const reason = err && err.message ? err.message : 'unsupported file';
          setMetaText('metaAudioNote', `Could not decode ${file.name}: ${reason}`);
          showToast(`Audio decode error: ${reason}`);
        }
      }

      // ====================================================================
      // 7. AUTOEQ SOLVER & CSV / TXT MEASUREMENT PARSERS
      // ====================================================================
      // Greedy residual placement followed by cyclic coordinate descent. Equal weight
      // per log-frequency sample gives each octave equal influence on the fit.
      // Keep full precision internally; only the final UI/export bands are rounded.
      function fitParametricEq(desiredDb, sr, maxBands = 8) {
        if (desiredDb.length !== LOG_FREQS.length ||
            !Array.from(desiredDb).every(Number.isFinite) || !Number.isFinite(sr) || sr < 1000) {
          throw new Error('Invalid frequency response or sample rate for EQ fitting');
        }
        const n = desiredDb.length;
        const maxFreq = Math.min(MAX_FREQ, sr * 0.49);
        const trig = getGridTrig(sr);
        const residual = Float64Array.from(desiredDb);
        const scratch = new Float64Array(n);
        const bands = [], curves = [];
        const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        // Samples above the usable Nyquist range must not influence the fit.
        const loss = (r, curve) => {
          let sum = 0, count = 0;
          for (let i = 0; i < n; i++) {
            if (LOG_FREQS[i] > maxFreq) continue;
            const e = r[i] - (curve ? curve[i] : 0);
            sum += e * e; count++;
          }
          return sum / Math.max(1, count);
        };
        function refine(seed, r, rounds = 40) {
          let band = { ...seed };
          const evaluate = b => {
            writeBandMagnitudeDb(scratch, b, sr, trig);
            return loss(r, scratch);
          };
          let score = evaluate(band);
          let steps = [0.5, 0.65, 2]; // octaves, log2(Q), dB
          for (let round = 0; round < rounds; round++) {
            let improved = false;
            for (let axis = 0; axis < 3; axis++) {
              if (axis === 1 && band.filterType !== 'peaking' && !engineHonorsShelfQ) continue;
              for (const direction of [-1, 1]) {
                const trial = { ...band };
                if (axis === 0) trial.frequency = clamp(band.frequency * 2 ** (direction * steps[0]), MIN_FREQ, maxFreq);
                if (axis === 1) trial.Q = clamp(band.Q * 2 ** (direction * steps[1]), 0.1, 18);
                if (axis === 2) trial.gain = clamp(band.gain + direction * steps[2], -BAND_GAIN_LIMIT_DB, BAND_GAIN_LIMIT_DB);
                const next = evaluate(trial);
                if (next < score - 1e-9) { band = trial; score = next; improved = true; }
              }
            }
            if (!improved) steps = steps.map(v => v * 0.5);
            if (steps[2] < 0.01) break;
          }
          return { band, score };
        }
        function polish(passes) {
          for (let pass = 0; pass < passes; pass++) {
            const before = loss(residual);
            for (let j = 0; j < bands.length; j++) {
              for (let i = 0; i < n; i++) residual[i] += curves[j][i];
              bands[j] = refine(bands[j], residual).band;
              writeBandMagnitudeDb(curves[j], bands[j], sr, trig);
              for (let i = 0; i < n; i++) residual[i] -= curves[j][i];
            }
            if (before - loss(residual) < 1e-5) break;
          }
        }
        const budget = clamp(Math.floor(maxBands) || 0, 0, EQ_MAX_BANDS);
        for (let k = 0; k < budget; k++) {
          if (Math.sqrt(loss(residual)) < 0.08) break;
          // Try the strongest residual extremum and two alternatives, so a
          // single uncorrectable spike cannot stall the entire fit.
          const peaks = [];
          for (let i = 0; i < n && LOG_FREQS[i] <= maxFreq; i++) {
            const v = Math.abs(residual[i]);
            if ((i === 0 || v >= Math.abs(residual[i - 1])) &&
                (i === n - 1 || LOG_FREQS[i + 1] > maxFreq || v >= Math.abs(residual[i + 1]))) peaks.push(i);
          }
          peaks.sort((a, b) => Math.abs(residual[b]) - Math.abs(residual[a]));
          let best = { score: loss(residual), band: null };
          for (const i of peaks.slice(0, 3)) {
            for (const Q of [0.7, 2, 6]) {
              const candidate = refine({ filterType: 'peaking', frequency: LOG_FREQS[i],
                gain: clamp(residual[i], -BAND_GAIN_LIMIT_DB, BAND_GAIN_LIMIT_DB), Q }, residual);
              if (candidate.score < best.score) best = candidate;
            }
          }
          // Shelves compete on the same full-grid loss as peaks.
          for (const [filterType, index] of [['lowshelf', 0], ['highshelf', n - 1]]) {
            let edge = index;
            while (LOG_FREQS[edge] > maxFreq) edge--;
            const candidate = refine({ filterType, frequency: filterType === 'lowshelf' ? 100 : Math.min(10000, maxFreq),
              gain: clamp(residual[edge], -BAND_GAIN_LIMIT_DB, BAND_GAIN_LIMIT_DB), Q: Math.SQRT1_2 }, residual);
            if (candidate.score < best.score) best = candidate;
          }
          if (!best.band || loss(residual) - best.score < 1e-4) break;
          bands.push(best.band);
          const curve = writeBandMagnitudeDb(new Float64Array(n), best.band, sr, trig);
          curves.push(curve);
          for (let i = 0; i < n; i++) residual[i] -= curve[i];
          polish(2);
        }
        polish(6);
        return bands.sort((a, b) => a.frequency - b.frequency).map((b, i) => ({
          ...b, id: `autoeq_${i + 1}_${Date.now()}`, enabled: true,
          frequency: Math.min(maxFreq, Math.round(b.frequency)), gain: Number(b.gain.toFixed(1)), Q: Number(b.Q.toFixed(2)),
          rationale: 'Iterative full-response target fit'
        }));
      }

      function sanitizeSolverOptions(o) {
        const bands = Math.round(Number(o && o.maxBands));
        return {
          maxBands: Number.isFinite(bands) ? Math.max(2, Math.min(10, bands)) : SOLVER_DEFAULTS.maxBands,
          treble: o && TREBLE_MODES.includes(o.treble) ? o.treble : SOLVER_DEFAULTS.treble
        };
      }

      // Fits at a fixed 48 kHz design rate so the result does not depend on the visitor's sound card.
      // The solver gets the app's own biquad evaluator, so it judges exactly the filters that are heard.
      async function computeAutoEqFit(shapingBands = [], { signal } = {}) {
        recomputeAcousticCurves();
        const desired = Float64Array.from(targetSplArray, (v, i) => v - stockIemSplArray[i]);
        const trig = getGridTrig(SOLVER_SR);
        const evalBand = (out, b) => writeBandMagnitudeDb(out, b, SOLVER_SR, trig);
        // Prompt-driven shaping is evaluated directly (it carries no `enabled` flag, and
        // computeBandMagnitudeDb treats that as a disabled band, which silently dropped it before).
        const tmp = new Float64Array(desired.length);
        for (const band of shapingBands) {
          evalBand(tmp, band);
          for (let i = 0; i < desired.length; i++) desired[i] += tmp[i];
        }
        const res = await fitParametricEqAsync(desired, LOG_FREQS, evalBand,
          { ...sanitizeSolverOptions(state.solver), sr: SOLVER_SR }, { signal });
        const stamp = Date.now();
        return {
          bands: res.bands.map((b, i) => ({ ...b, id: `autoeq_${i + 1}_${stamp}`, enabled: true, rationale: 'Weighted, smoothed target fit' })),
          stats: res.stats
        };
      }

      async function computeAutoEqBandsForCurrentIem(shapingBands = [], opts = {}) {
        return (await computeAutoEqFit(shapingBands, opts)).bands;
      }

      // Post-AutoEQ guidance uses the same response grid and margin as Auto preamp.
      // It never changes the fit or preamp without a user action.
      let autoEqHeadroomActive = false;
      let headroomDismissedKey = '';
      let headroomUndo = null;
      function headroomKey() {
        return JSON.stringify([state.bands, state.autoPreamp, currentSampleRate(), engineHonorsShelfQ]);
      }
      function analyzeAutoEqHeadroom(bands, curves, frequencies) {
        const total = new Float64Array(frequencies.length);
        bands.forEach((b, j) => {
          if (b.enabled) for (let i = 0; i < total.length; i++) total[i] += curves[j][i];
        });
        const preampFor = peak => peak > 0.1 ? Number((-(peak + 0.3)).toFixed(1)) : 0;
        let peak = 0, peakIndex = 0;
        for (let i = 0; i < total.length; i++) {
          if (total[i] > peak) { peak = total[i]; peakIndex = i; }
        }
        const preamp = preampFor(peak);
        let best = null;
        bands.forEach((b, j) => {
          if (!b.enabled) return;
          let remainingPeak = 0;
          for (let i = 0; i < total.length; i++) remainingPeak = Math.max(remainingPeak, total[i] - curves[j][i]);
          const withoutPreamp = preampFor(remainingPeak);
          const recovery = withoutPreamp - preamp;
          if (!best || recovery > best.recovery) best = { id: b.id, number: j + 1, withoutPreamp, recovery };
        });
        return { preamp, peakFrequency: frequencies[peakIndex], best: best && best.recovery >= 3 ? best : null };
      }
      function renderAutoEqHeadroomNotice() {
        let panel = document.getElementById('autoEqHeadroomNotice');
        if (!panel) {
          const table = document.getElementById('bandsTableContainer');
          if (!table) return;
          panel = document.createElement('div');
          panel.id = 'autoEqHeadroomNotice';
          panel.setAttribute('role', 'status');
          panel.setAttribute('aria-live', 'polite');
          panel.style.cssText = 'margin:12px 0;padding:14px;border:1px solid #c99c50;border-radius:12px;background:#fff8e8;color:#49391e;font-size:13px;line-height:1.5';
          table.before(panel);
        }
        const key = headroomKey();
        if (panel.dataset.key === key) return;
        panel.dataset.key = key;
        panel.replaceChildren();
        panel.hidden = true;
        if (!autoEqHeadroomActive || headroomDismissedKey === key) return;
        const addText = (text, bold = false) => {
          const el = document.createElement(bold ? 'strong' : 'p');
          el.textContent = text;
          panel.append(el);
        };
        const addButton = (label, action) => {
          const button = document.createElement('button');
          button.type = 'button'; button.textContent = label;
          button.style.cssText = 'margin:10px 8px 0 0;padding:6px 10px;border:1px solid #9c8053;border-radius:7px;background:#fff;cursor:pointer;color:#49391e';
          button.addEventListener('click', action);
          panel.append(button);
        };
        if (headroomUndo && headroomUndo.key === key) {
          panel.hidden = false;
          addText(`Band ${headroomUndo.number} disabled. Auto preamp is now ${state.preampDb.toFixed(1)} dB. The target match has changed.`);
          addButton('Undo', () => {
            if (headroomKey() !== key) return;
            headroomUndo = null;
            undoEq();
          });
          addButton('Dismiss', () => { headroomDismissedKey = key; panel.hidden = true; });
          return;
        }
        headroomUndo = null;
        if (!state.autoPreamp) return;
        const sr = currentSampleRate();
        const result = analyzeAutoEqHeadroom(state.bands, state.bands.map(b => getBandCurveDb(b, sr)), LOG_FREQS);
        if (result.preamp >= -12) return;
        panel.hidden = false;
        addText('This EQ needs unusually high headroom', true);
        const frequency = result.peakFrequency >= 1000 ? `${(result.peakFrequency / 1000).toFixed(1)} kHz` : `${Math.round(result.peakFrequency)} Hz`;
        addText(`Auto preamp is ${result.preamp.toFixed(1)} dB to compensate for a large combined EQ peak near ${frequency}. This reduces playback volume. A filter’s listed gain can be lower than its resonant peak.`);
        if (result.best) {
          const best = result.best;
          addText(`Disabling band ${best.number} would bring Auto preamp to approximately ${best.withoutPreamp.toFixed(1)} dB, but would change the target match. Compare the sound before keeping this change.`);
          addButton(`Disable band ${best.number}`, () => {
            if (headroomKey() !== key) return;
            const band = state.bands.find(b => b.id === best.id);
            if (!band || !band.enabled) return;
            pushEqHistory();
            band.enabled = false;
            headroomUndo = { key: headroomKey(), number: best.number };
            syncWebAudioBiquadNodes();
            renderBandsTable();
          });
        } else {
          addText('Several filters contribute to the headroom requirement; disabling any one band would recover less than 3 dB. Try reducing boosts and compare the resulting target match.');
        }
        addButton('Keep current EQ', () => { headroomDismissedKey = key; panel.hidden = true; });
      }

      let autoEqRun = null; // the solve in flight, if any
      async function runAutoEqSolverToCurrentTarget() {
        if (autoEqRun) autoEqRun.controller.abort(); // a newer request supersedes an older one
        const run = { controller: new AbortController() };
        autoEqRun = run;
        const btn = document.getElementById('btnAutoEqToTarget');
        const label = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'Solving…'; }
        try {
          const { bands, stats } = await computeAutoEqFit([], { signal: run.controller.signal });
          if (autoEqRun !== run) return;
          pushEqHistory();
          state.bands = bands;
          autoEqHeadroomActive = true;
          headroomDismissedKey = "";
          headroomUndo = null;
          document.getElementById("autoEqHeadroomNotice")?.removeAttribute("data-key");
          state.selectedBandId = state.bands[0]?.id || 'b1';
          state.isEqActive = true;
          updateAbButtonUi();
          syncWebAudioBiquadNodes();
          renderBandsTable();
          showToast(bands.length === 0
            ? `Already within ${stats.rmsBefore.toFixed(1)} dB of ${getTargetLabel()}; no EQ bands needed.`
            : `AutoEQ: ${bands.length} band${bands.length === 1 ? '' : 's'}, error ${stats.rmsBefore.toFixed(1)} to ${stats.rmsAfter.toFixed(1)} dB RMS (100 Hz-10 kHz), matched to ${getTargetLabel()}`);
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          console.error('[AutoEQ] solve failed', err);
          showToast(`AutoEQ failed: ${err && err.message ? err.message : err}`);
        } finally {
          if (autoEqRun === run) {
            autoEqRun = null;
            if (btn) { btn.disabled = false; btn.textContent = label; }
          }
        }
      }

      function syncSolverControlsUi() {
        const b = document.getElementById('solverBandsSelect');
        const t = document.getElementById('solverTrebleSelect');
        if (b) b.value = String(state.solver.maxBands);
        if (t) t.value = state.solver.treble;
      }

      function injectSolverControls() {
        const btn = document.getElementById('btnAutoEqToTarget');
        if (!btn || document.getElementById('solverBandsSelect')) return;
        const selCls = 'bg-[#F4F0EA] border border-[#DED8CC] rounded-lg px-1.5 py-1 text-[11px] font-bold text-[#1E1D1A] cursor-pointer focus:outline-none';
        const lblCls = 'flex items-center gap-1 text-[11px] font-semibold text-[#5C5852]';
        const wrap = document.createElement('div');
        wrap.className = 'flex items-center gap-2';
        wrap.innerHTML = `
          <label class="${lblCls}" title="Most bands AutoEQ may use. It uses fewer when extra bands would not help.">Bands
            <select id="solverBandsSelect" class="${selCls}">${[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `<option value="${n}">${n}</option>`).join('')}</select>
          </label>
          <label class="${lblCls}" title="How AutoEQ treats the top end, where measurements vary most from ear to ear. Gentle: fit above 8 kHz with low weight and small boosts. Off: leave everything above about 10 kHz alone. Full: fit it exactly as measured.">Treble
            <select id="solverTrebleSelect" class="${selCls}"><option value="gentle">Gentle</option><option value="off">Off</option><option value="full">Full</option></select>
          </label>`;
        btn.parentElement.insertBefore(wrap, btn);
        const onChange = () => {
          state.solver = sanitizeSolverOptions({
            maxBands: document.getElementById('solverBandsSelect').value,
            treble: document.getElementById('solverTrebleSelect').value
          });
          scheduleSaveSession();
        };
        document.getElementById('solverBandsSelect').addEventListener('change', onChange);
        document.getElementById('solverTrebleSelect').addEventListener('change', onChange);
        syncSolverControlsUi();
      }

      // Parsing and resampling live in js/squig.js (unit-tested). Dense data is averaged per grid
      // cell rather than decimated, so measurement noise is not aliased into the 512-point grid.
      function parseMeasurementTextToCurve(rawText) {
        const pts = parseFrPoints(rawText);
        if (pts.length < 8) return null;
        return resampleToGrid(pts, LOG_FREQS);
      }

      // Thin wrapper kept for the AutoEq "official ParametricEQ.txt" loader. The parsing and the
      // apply step live in section 13b, shared with every other import format.
      function applyEqualizerApoTextToState(rawText, rationaleLabel = 'Imported from Equalizer APO') {
        const res = parseEqualizerApo(rawText, rationaleLabel);
        if (!applyImportedPreset(res)) return 0;
        if (res.warnings.length) renderImportReport(res, '');
        return res.bands.length;
      }

      // ====================================================================
      // 8. HIGH-DPI 60FPS DUAL-AXIS HTML5 CANVAS RENDERER
      // ====================================================================
      const canvas = document.getElementById('acousticCanvas');
      const ctx2d = canvas.getContext('2d');
      let draggingBandId = null;
      let dragHistoryPushed = false; // one undo step per drag, taken on the first real movement
      let hoveredBandId = null;
      let hoverMouseCoords = null;

      function getPlotGeometry() {
        const rect = canvas.getBoundingClientRect();
        const padLeft = 64;   // Clean room for Left Y-Axis dB labels
        const padRight = 88;  // Generous 88px right margin so '-90 dBFS' & '20 kHz' never touch the border
        // Taller top margin on narrow screens so the legend can wrap onto 2-3 rows
        const padTop = rect.width >= 800 ? 34 : (rect.width >= 480 ? 52 : 70);
        const padBottom = 42;
        const plotW = Math.max(150, rect.width - padLeft - padRight);
        const plotH = Math.max(120, rect.height - padTop - padBottom);
        return { W: rect.width, H: rect.height, padLeft, padRight, padTop, padBottom, plotW, plotH };
      }

      // Legend drawn in the top margin: explains every curve on the graph
      function isDarkThemeActive() {
        return document.documentElement.getAttribute('data-theme') === 'dark';
      }

      // Legend drawn in the top margin: explains every curve on the graph
      function drawLegend(g) {
        const { padLeft, plotW } = g;
        const dark = isDarkThemeActive();
        const tgt = getTargetLabel();
        const items = [];
        if (state.selectedIemKey !== 'flat_none') {
          items.push({ label: 'Stock IEM', color: dark ? '#90929D' : '#656772', width: 2.2, dash: [7, 5] });
        }
        if (state.targetCurveKey !== 'none') {
          items.push({ label: `Target: ${tgt.length > 18 ? tgt.slice(0, 17) + '…' : tgt}`, color: dark ? '#55DBC1' : '#006B58', width: 2.6 });
        }
        items.push({
          label: state.isEqActive ? 'Post-EQ' : 'Response (EQ off)',
          color: state.isEqActive ? (dark ? '#BAC3FF' : '#4355B9') : (dark ? '#8F909A' : '#57534E'),
          width: 3.5
        });
        items.push({ label: 'EQ filter', color: dark ? 'rgba(130, 180, 255, 0.85)' : 'rgba(35, 87, 137, 0.85)', width: 2.0 });
        if (state.showLiveFft) {
          items.push({ label: 'Live FFT', color: dark ? 'rgba(255, 184, 112, 0.9)' : 'rgba(217, 119, 36, 0.9)', width: 1.8 });
        }

        ctx2d.font = '600 11.5px "JetBrains Mono", monospace';
        ctx2d.textAlign = 'left';
        const swatchW = 24, gap = 7, itemGap = 18, rowH = 17;
        let x = padLeft;
        let y = 12;

        items.forEach((it) => {
          const w = swatchW + gap + ctx2d.measureText(it.label).width;
          if (x > padLeft && x + w > padLeft + plotW) {
            x = padLeft;
            y += rowH;
          }
          ctx2d.beginPath();
          ctx2d.setLineDash(it.dash || []);
          ctx2d.strokeStyle = it.color;
          ctx2d.lineWidth = it.width;
          ctx2d.moveTo(x, y);
          ctx2d.lineTo(x + swatchW, y);
          ctx2d.stroke();
          ctx2d.setLineDash([]);
          ctx2d.fillStyle = dark ? '#C5C6D0' : '#45464F';
          ctx2d.fillText(it.label, x + swatchW + gap, y + 4);
          x += w + itemGap;
        });
      }

      const IDLE_REDRAW_MS = 250;   // safety net: even if a change forgets requestRedraw(), it shows within this long
      let lastCanvasDrawAt = 0;
      function isCanvasAnimating() { return state.isPlaying || draggingBandId !== null; }

      // The frame loop itself never stops, but it only does the (expensive) drawing when needed. The next
      // frame is requested first, so an exception while drawing cannot kill the loop.
      function renderCanvasLoop(now) {
        requestAnimationFrame(renderCanvasLoop);
        const t = typeof now === 'number' ? now : performance.now();
        if (!canvasDirty && !isCanvasAnimating() && t - lastCanvasDrawAt < IDLE_REDRAW_MS) return;
        canvasDirty = false;
        lastCanvasDrawAt = t;
        drawCanvasFrame();
      }

      function setupRenderScheduling() {
        if (typeof ResizeObserver === 'function') new ResizeObserver(requestRedraw).observe(canvas);
        window.addEventListener('resize', requestRedraw);
        document.addEventListener('visibilitychange', requestRedraw);
        // Theme changes (the toggle sets data-theme on <html>).
        new MutationObserver(requestRedraw).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        // Web fonts used by the canvas text load after first paint.
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(requestRedraw);
        // Any user input might change what is drawn (toggles, selects, sliders, keys): cheap catch-all.
        for (const type of ['input', 'change', 'click', 'keydown']) document.addEventListener(type, requestRedraw, true);
      }

      function drawCanvasFrame() {
        const geom = getPlotGeometry();
        const dark = isDarkThemeActive();
        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.floor(geom.W * dpr) || canvas.height !== Math.floor(geom.H * dpr)) {
          canvas.width = Math.floor(geom.W * dpr);
          canvas.height = Math.floor(geom.H * dpr);
        }

        ctx2d.save();
        ctx2d.scale(dpr, dpr);

        const { W, H, padLeft, padTop, plotW, plotH } = geom;

        // 1. Material You Tonal Plot Surface
        ctx2d.fillStyle = dark ? '#0F1117' : '#FFFFFF';
        ctx2d.fillRect(0, 0, W, H);
        ctx2d.fillStyle = dark ? '#15171E' : '#F6F5FC';
        ctx2d.fillRect(padLeft, padTop, plotW, plotH);

        // 2. Logarithmic Frequency Grid (20 Hz to 20 kHz)
        const freqGrid = [
          { f: 20, label: '20Hz' },
          { f: 30, label: '' },
          { f: 50, label: '50Hz' },
          { f: 100, label: '100Hz' },
          { f: 200, label: '200Hz' },
          { f: 500, label: '500Hz' },
          { f: 1000, label: '1kHz' },
          { f: 2000, label: '2kHz' },
          { f: 5000, label: '5kHz' },
          { f: 10000, label: '10kHz' },
          { f: 20000, label: '20kHz' }
        ];

        ctx2d.font = '600 12.5px "JetBrains Mono", monospace';
        ctx2d.textAlign = 'center';

        freqGrid.forEach(({ f, label }) => {
          const x = padLeft + freqToNormX(f) * plotW;
          ctx2d.strokeStyle = label
            ? (dark ? '#282B36' : '#E2E1EC')
            : (dark ? '#1E2029' : '#ECEBF5');
          ctx2d.lineWidth = label ? 1.1 : 1.0;
          ctx2d.beginPath();
          ctx2d.moveTo(x, padTop);
          ctx2d.lineTo(x, padTop + plotH);
          ctx2d.stroke();

          if (label) {
            ctx2d.fillStyle = dark ? '#90929D' : '#5A5B65';
            ctx2d.fillText(label, x, padTop + plotH + 23);
          }
        });

        // 3. Left Y-Axis (Relative dB -20 to +20) & Right Y-Axis (Live FFT -90 to 0 dBFS)
        const relDbTicks = [-20, -15, -10, -5, 0, 5, 10, 15, 20];
        relDbTicks.forEach((relDb) => {
          const normY = relDbToNormY(relDb);
          const y = padTop + normY * plotH;

          ctx2d.strokeStyle = relDb === 0
            ? (dark ? '#4B4E5E' : '#B5B6C4')
            : (dark ? '#232630' : '#E6E5F0');
          ctx2d.lineWidth = relDb === 0 ? 1.5 : 1.0;
          ctx2d.beginPath();
          ctx2d.moveTo(padLeft, y);
          ctx2d.lineTo(padLeft + plotW, y);
          ctx2d.stroke();

          // Left Axis Label (Relative dB)
          ctx2d.textAlign = 'right';
          ctx2d.fillStyle = relDb === 0
            ? (dark ? '#E2E2E9' : '#1A1B21')
            : (dark ? '#8F909A' : '#656772');
          const sign = relDb > 0 ? '+' : '';
          ctx2d.fillText(`${sign}${relDb}dB`, padLeft - 10, y + 4);

          // Right Axis Label (dBFS)
          const dbfsVal = Math.round(normYToDbfs(normY));
          ctx2d.textAlign = 'right';
          ctx2d.fillStyle = dark ? '#FFB870' : '#9A5500';
          ctx2d.fillText(`${dbfsVal} dBFS`, W - 16, y + 4);
        });

        // Clip Plot Region
        ctx2d.save();
        ctx2d.beginPath();
        ctx2d.rect(padLeft, padTop, plotW, plotH);
        ctx2d.clip();

        // 4. Full-Range Live FFT Spectrum (-90 dBFS to 0 dBFS)
        if (audioCtx && postAnalyser && state.isPlaying) {
          const elapsed = getPlaybackPosition();
          const timeCurEl = document.getElementById('timeCurrent');
          const seekEl = document.getElementById('seekSlider');
          if (timeCurEl) timeCurEl.textContent = formatTime(elapsed);
          if (seekEl && document.activeElement !== seekEl) seekEl.value = elapsed;

          if (state.showLiveFft && floatFftPost && floatFftPre) {
            postAnalyser.getFloatFrequencyData(floatFftPost);
            preAnalyser.getFloatFrequencyData(floatFftPre);

            const nyquist = audioCtx.sampleRate / 2;
            const binCount = postAnalyser.frequencyBinCount;

            // Pre-EQ FFT Trace
            ctx2d.beginPath();
            for (let i = 0; i < NUM_FREQ_POINTS; i++) {
              const f = LOG_FREQS[i];
              const exactBin = (f / nyquist) * binCount;
              const b0 = Math.max(0, Math.min(binCount - 1, Math.floor(exactBin)));
              const b1 = Math.min(binCount - 1, b0 + 1);
              const frac = exactBin - b0;
              const rawDbfs = floatFftPre[b0] + frac * (floatFftPre[b1] - floatFftPre[b0]);
              const boostedDbfs = (Number.isFinite(rawDbfs) ? rawDbfs : -100) + state.fftGainOffsetDb;

              const x = padLeft + (i / (NUM_FREQ_POINTS - 1)) * plotW;
              const y = padTop + dbfsToNormY(boostedDbfs) * plotH;
              if (i === 0) ctx2d.moveTo(x, y);
              else ctx2d.lineTo(x, y);
            }
            ctx2d.strokeStyle = dark ? 'rgba(160, 164, 180, 0.4)' : 'rgba(110, 106, 99, 0.45)';
            ctx2d.lineWidth = 1.5;
            ctx2d.stroke();

            // Post-EQ Full-Scale FFT Spectrum Fill
            ctx2d.beginPath();
            ctx2d.moveTo(padLeft, padTop + plotH);
            for (let i = 0; i < NUM_FREQ_POINTS; i++) {
              const f = LOG_FREQS[i];
              const exactBin = (f / nyquist) * binCount;
              const b0 = Math.max(0, Math.min(binCount - 1, Math.floor(exactBin)));
              const b1 = Math.min(binCount - 1, b0 + 1);
              const frac = exactBin - b0;
              const rawDbfs = floatFftPost[b0] + frac * (floatFftPost[b1] - floatFftPost[b0]);
              const boostedDbfs = (Number.isFinite(rawDbfs) ? rawDbfs : -100) + state.fftGainOffsetDb;

              const x = padLeft + (i / (NUM_FREQ_POINTS - 1)) * plotW;
              const y = padTop + dbfsToNormY(boostedDbfs) * plotH;
              ctx2d.lineTo(x, y);
            }
            ctx2d.lineTo(padLeft + plotW, padTop + plotH);
            ctx2d.closePath();

            const grad = ctx2d.createLinearGradient(0, padTop, 0, padTop + plotH);
            grad.addColorStop(0.0, dark ? 'rgba(255, 184, 112, 0.34)' : 'rgba(217, 119, 36, 0.34)');
            grad.addColorStop(0.65, dark ? 'rgba(255, 184, 112, 0.12)' : 'rgba(217, 119, 36, 0.14)');
            grad.addColorStop(1.0, 'rgba(255, 184, 112, 0.01)');
            ctx2d.fillStyle = grad;
            ctx2d.fill();

            ctx2d.strokeStyle = dark ? 'rgba(255, 184, 112, 0.88)' : 'rgba(217, 119, 36, 0.85)';
            ctx2d.lineWidth = 1.8;
            ctx2d.stroke();
          }
        }

        // 5. Individual Filter Band Shaded Regions + Composite Filter Transfer Curve
        const zeroY = padTop + relDbToNormY(0) * plotH;
        const sr = audioCtx ? audioCtx.sampleRate : 48000;
        state.bands.forEach((band, idx) => {
          if (!band.enabled) return;
          const color = BAND_COLORS[idx % BAND_COLORS.length];
          const bDb = getBandCurveDb(band, sr);
          const isFocus = band.id === state.selectedBandId || band.id === hoveredBandId;

          ctx2d.beginPath();
          ctx2d.moveTo(padLeft, zeroY);
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            const x = padLeft + (i / (NUM_FREQ_POINTS - 1)) * plotW;
            const y = padTop + relDbToNormY(bDb[i]) * plotH;
            ctx2d.lineTo(x, y);
          }
          ctx2d.lineTo(padLeft + plotW, zeroY);
          ctx2d.closePath();

          ctx2d.fillStyle = isFocus ? `${color}38` : `${color}16`;
          ctx2d.fill();
        });

        // Composite EQ Filter Transfer Line
        ctx2d.beginPath();
        for (let i = 0; i < NUM_FREQ_POINTS; i++) {
          const x = padLeft + (i / (NUM_FREQ_POINTS - 1)) * plotW;
          const y = padTop + relDbToNormY(state.isEqActive ? compositeEqDbArray[i] : 0) * plotH;
          if (i === 0) ctx2d.moveTo(x, y);
          else ctx2d.lineTo(x, y);
        }
        ctx2d.strokeStyle = dark ? 'rgba(130, 180, 255, 0.78)' : 'rgba(35, 87, 137, 0.75)';
        ctx2d.lineWidth = 2.0;
        ctx2d.stroke();

        // 6. Custom Target Curve (M3 Secondary Teal)
        if (state.targetCurveKey !== 'none') {
          ctx2d.beginPath();
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            const x = padLeft + (i / (NUM_FREQ_POINTS - 1)) * plotW;
            const y = padTop + relDbToNormY(targetSplArray[i]) * plotH;
            if (i === 0) ctx2d.moveTo(x, y);
            else ctx2d.lineTo(x, y);
          }
          ctx2d.strokeStyle = dark ? '#55DBC1' : '#006B58';
          ctx2d.lineWidth = 2.6;
          ctx2d.stroke();
        }

        // 7. Raw Stock IEM Measurement Curve (Dashed Neutral Slate)
        if (state.selectedIemKey !== 'flat_none') {
          ctx2d.beginPath();
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            const x = padLeft + (i / (NUM_FREQ_POINTS - 1)) * plotW;
            const y = padTop + relDbToNormY(stockIemSplArray[i]) * plotH;
            if (i === 0) ctx2d.moveTo(x, y);
            else ctx2d.lineTo(x, y);
          }
          ctx2d.setLineDash([7, 5]);
          ctx2d.strokeStyle = dark ? '#8F909A' : '#6E6A63';
          ctx2d.lineWidth = 2.2;
          ctx2d.stroke();
          ctx2d.setLineDash([]);
        }

        // 8. Post-EQ IEM Response Curve (M3 Primary Indigo)
        ctx2d.beginPath();
        for (let i = 0; i < NUM_FREQ_POINTS; i++) {
          const x = padLeft + (i / (NUM_FREQ_POINTS - 1)) * plotW;
          const postDb = stockIemSplArray[i] + (state.isEqActive ? compositeEqDbArray[i] : 0);
          const y = padTop + relDbToNormY(postDb) * plotH;
          if (i === 0) ctx2d.moveTo(x, y);
          else ctx2d.lineTo(x, y);
        }
        ctx2d.strokeStyle = state.isEqActive
          ? (dark ? '#BAC3FF' : '#4355B9')
          : (dark ? '#757680' : '#57534E');
        ctx2d.lineWidth = 3.5;
        ctx2d.stroke();

        // Hover Crosshair Guide
        if (hoverMouseCoords) {
          ctx2d.strokeStyle = dark ? 'rgba(226, 226, 233, 0.25)' : 'rgba(24, 23, 21, 0.25)';
          ctx2d.lineWidth = 1.2;
          ctx2d.beginPath();
          ctx2d.moveTo(hoverMouseCoords.x, padTop);
          ctx2d.lineTo(hoverMouseCoords.x, padTop + plotH);
          ctx2d.stroke();
        }

        ctx2d.restore(); // End clip

        // 9. Draggable Band Handles
        state.bands.forEach((band, idx) => {
          const color = BAND_COLORS[idx % BAND_COLORS.length];
          const x = padLeft + freqToNormX(band.frequency) * plotW;
          const handleRelDb = band.filterType === 'lowpass' || band.filterType === 'highpass' ? 0 : band.gain;
          const y = padTop + relDbToNormY(handleRelDb) * plotH;

          const isSelected = band.id === state.selectedBandId;
          const isHover = band.id === hoveredBandId || band.id === draggingBandId;

          if (isSelected || isHover) {
            ctx2d.beginPath();
            ctx2d.arc(x, y, 16, 0, Math.PI * 2);
            ctx2d.fillStyle = `${color}33`;
            ctx2d.fill();
            ctx2d.strokeStyle = color;
            ctx2d.lineWidth = 2;
            ctx2d.stroke();
          }

          ctx2d.beginPath();
          ctx2d.arc(x, y, 11, 0, Math.PI * 2);
          ctx2d.fillStyle = band.enabled ? color : (dark ? '#525460' : '#9E9587');
          ctx2d.fill();
          ctx2d.strokeStyle = dark ? '#191B21' : '#FFFFFF';
          ctx2d.lineWidth = 2.2;
          ctx2d.stroke();

          ctx2d.fillStyle = '#FFFFFF';
          ctx2d.font = '700 12.5px "JetBrains Mono", monospace';
          ctx2d.textAlign = 'center';
          ctx2d.fillText(String(idx + 1), x, y + 4.5);
        });

        // Outer Plot Border
        ctx2d.strokeStyle = dark ? '#383942' : '#C5C6D0';
        ctx2d.lineWidth = 1.5;
        ctx2d.strokeRect(padLeft, padTop, plotW, plotH);

        // Legend (top margin)
        drawLegend(geom);

        ctx2d.restore();
      }

      // ====================================================================
      // 9. CANVAS POINTER INTERACTION (DRAG FREQUENCY/GAIN, WHEEL Q)
      // ====================================================================
      function getPointerCanvasPos(e) {
        const rect = canvas.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        return { x: clientX - rect.left, y: clientY - rect.top };
      }

      function findBandNearPoint(pt, radius = 22) {
        const { padLeft, padTop, plotW, plotH } = getPlotGeometry();
        let best = null;
        let minDist = radius;
        state.bands.forEach((band) => {
          const bx = padLeft + freqToNormX(band.frequency) * plotW;
          const relDb = band.filterType === 'lowpass' || band.filterType === 'highpass' ? 0 : band.gain;
          const by = padTop + relDbToNormY(relDb) * plotH;
          const dist = Math.hypot(pt.x - bx, pt.y - by);
          if (dist < minDist) {
            minDist = dist;
            best = band;
          }
        });
        return best;
      }

      // Pointer Events cover mouse, touch and pen with one code path. Touch gets a larger hit radius.
      // `touchstart` is cancelled only when it lands on a band handle, so the page can still be
      // scrolled by touching empty parts of the graph.
      const HANDLE_RADIUS_MOUSE = 22;
      const HANDLE_RADIUS_TOUCH = 34;
      let activePointerId = null;

      function endBandDrag(e) {
        if (draggingBandId === null) return;
        if (e && e.pointerId !== undefined && activePointerId !== null && e.pointerId !== activePointerId) return;
        try { if (activePointerId !== null) canvas.releasePointerCapture(activePointerId); } catch (_) {}
        draggingBandId = null;
        activePointerId = null;
        dragHistoryPushed = false;
      }

      canvas.addEventListener('touchstart', (e) => {
        if (e.touches.length === 1 && findBandNearPoint(getPointerCanvasPos(e), HANDLE_RADIUS_TOUCH)) e.preventDefault();
      }, { passive: false });

      canvas.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== undefined && e.button !== 0) return;
        const pt = getPointerCanvasPos(e);
        const hit = findBandNearPoint(pt, e.pointerType === 'touch' ? HANDLE_RADIUS_TOUCH : HANDLE_RADIUS_MOUSE);
        if (hit) {
          state.selectedBandId = hit.id;
          draggingBandId = hit.id;
          activePointerId = e.pointerId !== undefined ? e.pointerId : null;
          dragHistoryPushed = false;
          try { if (activePointerId !== null) canvas.setPointerCapture(activePointerId); } catch (_) {}
          try { canvas.focus({ preventScroll: true }); } catch (_) {}
          renderBandsTable();
          updateActiveBandPillUi();
        }
      });

      canvas.addEventListener('pointermove', (e) => {
        requestRedraw();
        const pt = getPointerCanvasPos(e);
        const { padLeft, padTop, plotW, plotH } = getPlotGeometry();

        if (e.pointerType !== 'touch' && pt.x >= padLeft && pt.x <= padLeft + plotW && pt.y >= padTop && pt.y <= padTop + plotH) {
          hoverMouseCoords = pt;
          const normX = (pt.x - padLeft) / plotW;
          const hoverF = Math.round(normXToFreq(normX));
          const idx = Math.min(NUM_FREQ_POINTS - 1, Math.max(0, Math.round(normX * (NUM_FREQ_POINTS - 1))));
          const stockSpl = (state.normRefSpl + stockIemSplArray[idx]).toFixed(1);
          const postSpl = (state.normRefSpl + stockIemSplArray[idx] + (state.isEqActive ? compositeEqDbArray[idx] : 0)).toFixed(1);
          const eqDelta = compositeEqDbArray[idx].toFixed(1);

          const cursorEl = document.getElementById('cursorReadout');
          if (cursorEl) {
            cursorEl.classList.remove('hidden');
            cursorEl.textContent = `${hoverF} Hz | Stock: ${stockSpl} dB | Post-EQ: ${postSpl} dB | Filter: ${eqDelta > 0 ? '+' : ''}${eqDelta} dB`;
          }
        } else if (e.pointerType !== 'touch') {
          hoverMouseCoords = null;
          document.getElementById('cursorReadout')?.classList.add('hidden');
        }

        if (draggingBandId) {
          if (activePointerId !== null && e.pointerId !== undefined && e.pointerId !== activePointerId) return;
          const normX = (pt.x - padLeft) / plotW;
          const normY = (pt.y - padTop) / plotH;
          const newFreq = Math.round(Math.max(20, Math.min(20000, normXToFreq(normX))));
          const newGain = Number(Math.max(-BAND_GAIN_LIMIT_DB, Math.min(BAND_GAIN_LIMIT_DB, normYToRelDb(normY))).toFixed(1));

          const band = state.bands.find((b) => b.id === draggingBandId);
          if (band) {
            if (!dragHistoryPushed) {
              pushEqHistory();
              dragHistoryPushed = true;
            }
            band.frequency = newFreq;
            if (band.filterType !== 'lowpass' && band.filterType !== 'highpass') {
              band.gain = newGain;
            }
            syncWebAudioBiquadNodes();
            updateBandRowInputsInPlace(band);
          }
        } else if (e.pointerType !== 'touch') {
          const hit = findBandNearPoint(pt);
          hoveredBandId = hit ? hit.id : null;
        }
      });

      canvas.addEventListener('pointerup', endBandDrag);
      canvas.addEventListener('pointercancel', endBandDrag);
      canvas.addEventListener('lostpointercapture', endBandDrag);

      canvas.addEventListener('pointerleave', (e) => {
        requestRedraw();
        if (e.pointerType === 'touch') return;
        hoverMouseCoords = null;
        document.getElementById('cursorReadout')?.classList.add('hidden');
      });

      // Keyboard control (also the accessible route). Focus the graph with Tab, then:
      //   Left/Right = frequency, Up/Down = gain, PageUp/PageDown = Q (Shift = bigger steps).
      canvas.tabIndex = 0;
      canvas.setAttribute('role', 'application');
      canvas.setAttribute('aria-label', 'Equalizer graph. Left and right arrows change the selected band frequency, up and down change gain, Page Up and Page Down change Q. Hold Shift for larger steps.');
      let eqLiveRegion = null;
      function announceBand(band) {
        if (!eqLiveRegion) {
          eqLiveRegion = document.createElement('div');
          eqLiveRegion.className = 'sr-only';
          eqLiveRegion.setAttribute('role', 'status');
          eqLiveRegion.setAttribute('aria-live', 'polite');
          canvas.insertAdjacentElement('afterend', eqLiveRegion);
        }
        const n = state.bands.indexOf(band) + 1;
        eqLiveRegion.textContent = `Band ${n}, ${band.filterType}, ${band.frequency} hertz, ${band.gain} decibels, Q ${band.Q}`;
      }

      canvas.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const band = state.bands.find((b) => b.id === state.selectedBandId);
        if (!band) return;
        const pass = band.filterType === 'lowpass' || band.filterType === 'highpass';
        const clampTo = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
        const dir = (e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'PageUp') ? 1 : -1;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          beginManualEdit();
          band.frequency = Math.round(clampTo(band.frequency * Math.pow(2, dir * (e.shiftKey ? 1 / 6 : 1 / 24)), 20, 20000));
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          if (pass) { e.preventDefault(); return; }
          beginManualEdit();
          band.gain = Number(clampTo(band.gain + dir * (e.shiftKey ? 2 : 0.5), -BAND_GAIN_LIMIT_DB, BAND_GAIN_LIMIT_DB).toFixed(1));
        } else if (e.key === 'PageUp' || e.key === 'PageDown') {
          beginManualEdit();
          band.Q = Number(clampTo(band.Q + dir * (e.shiftKey ? 1 : 0.2), 0.1, 18).toFixed(2));
        } else {
          return;
        }
        e.preventDefault();
        syncWebAudioBiquadNodes();
        updateBandRowInputsInPlace(band);
        announceBand(band);
      });

      canvas.addEventListener('wheel', (e) => {
        requestRedraw();
        const pt = getPointerCanvasPos(e);
        const target = findBandNearPoint(pt) || state.bands.find((b) => b.id === state.selectedBandId);
        if (!target) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.2 : -0.2;
        beginManualEdit();
        target.Q = Number(Math.max(0.1, Math.min(18.0, target.Q + delta)).toFixed(2));
        syncWebAudioBiquadNodes();
        updateBandRowInputsInPlace(target);
      }, { passive: false });

      // ====================================================================
      // 10. SPACIOUS DOM RENDERERS & EVENT HANDLERS
      // ====================================================================
      function showToast(msg) {
        const t = document.getElementById('toastBanner');
        if (!t) return;
        t.textContent = msg;
        t.classList.remove('opacity-0', 'translate-y-2');
        t.classList.add('opacity-100', 'translate-y-0');
        clearTimeout(t._timer);
        t._timer = setTimeout(() => {
          t.classList.remove('opacity-100', 'translate-y-0');
          t.classList.add('opacity-0', 'translate-y-2');
        }, 2600);
      }

      function formatTime(sec) {
        if (!Number.isFinite(sec) || sec < 0) return '0:00';
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m}:${String(s).padStart(2, '0')}`;
      }

      function updatePlayButtonUi() {
        const iconPlay = document.getElementById('iconPlay');
        const iconPause = document.getElementById('iconPause');
        const txt = document.getElementById('playBtnText');
        if (state.isPlaying) {
          iconPlay.classList.add('hidden');
          iconPause.classList.remove('hidden');
          txt.textContent = 'Pause';
        } else {
          iconPlay.classList.remove('hidden');
          iconPause.classList.add('hidden');
          txt.textContent = 'Play';
        }
      }

      function updateTransportDurationUi() {
        const durEl = document.getElementById('timeDuration');
        const seekEl = document.getElementById('seekSlider');
        if (durEl) durEl.textContent = formatTime(state.duration);
        if (seekEl) seekEl.max = state.duration;
      }

      function updateActiveBandPillUi() {
        requestRedraw();
        const pill = document.getElementById('activeBandPill');
        if (!pill) return;
        const idx = state.bands.findIndex((b) => b.id === state.selectedBandId);
        const b = state.bands[idx] || state.bands[0];
        if (!b) return;
        const sign = b.gain > 0 ? '+' : '';
        pill.textContent = `Band ${idx + 1} (${b.filterType.toUpperCase()}): ${b.frequency} Hz | ${sign}${b.gain.toFixed(1)} dB | Q ${b.Q.toFixed(2)}`;
      }

      function updateBandRowInputsInPlace(band) {
        const row = document.querySelector(`[data-band-row="${band.id}"]`);
        if (!row) return;
        const fNum = row.querySelector('.band-freq-num');
        const fRng = row.querySelector('.band-freq-rng');
        const gNum = row.querySelector('.band-gain-num');
        const gRng = row.querySelector('.band-gain-rng');
        const qNum = row.querySelector('.band-q-num');
        const qRng = row.querySelector('.band-q-rng');

        if (fNum && document.activeElement !== fNum) fNum.value = band.frequency;
        if (fRng && document.activeElement !== fRng) fRng.value = Math.round(freqToNormX(band.frequency) * 1000);
        if (gNum && document.activeElement !== gNum) gNum.value = band.gain;
        if (gRng && document.activeElement !== gRng) gRng.value = band.gain;
        if (qNum && document.activeElement !== qNum) qNum.value = band.Q;
        if (qRng && document.activeElement !== qRng) qRng.value = band.Q;
      }

      function renderBandsTable() {
        requestRedraw();
        const container = document.getElementById('bandsTableContainer');
        if (!container) return;
        container.innerHTML = '';

        state.bands.forEach((band, idx) => {
          const color = BAND_COLORS[idx % BAND_COLORS.length];
          const isSelected = band.id === state.selectedBandId;
          const isPass = band.filterType === 'lowpass' || band.filterType === 'highpass';

          const row = document.createElement('div');
          row.setAttribute('data-band-row', band.id);
          row.className = `rounded-xl p-3.5 border transition ${
            isSelected
              ? 'bg-[#F4F0EA] border-[#C84B31] shadow-2xs'
              : 'bg-[#FBF9F5] hover:bg-[#F4F0EA]/60 border-[#DED8CC]'
          }`;

          row.innerHTML = `
            <div class="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
              <!-- Band Toggle, Badge & Filter Type (3 cols) -->
              <div class="sm:col-span-3 flex items-center gap-2.5">
                <input type="checkbox" class="band-enable-chk accent-[#C84B31] w-4 h-4 cursor-pointer shrink-0" ${band.enabled ? 'checked' : ''} />
                <span class="w-6 h-6 rounded-full font-mono-num text-xs font-bold text-[#FBF9F5] flex items-center justify-center shrink-0" style="background-color: ${band.enabled ? color : '#9E9587'}">
                  ${idx + 1}
                </span>
                <select class="band-type-sel w-full bg-[#FBF9F5] border border-[#DED8CC] rounded-lg px-2 py-1.5 text-sm font-semibold text-[#1E1D1A] focus:outline-none focus:border-[#C84B31]">
                  ${FILTER_TYPES.map((ft) => `<option value="${ft.value}" ${ft.value === band.filterType ? 'selected' : ''}>${ft.short}</option>`).join('')}
                </select>
              </div>

              <!-- Frequency (3 cols) -->
              <div class="sm:col-span-3 flex flex-col gap-1">
                <div class="flex items-center justify-between text-xs">
                  <span class="font-semibold text-[#5C5852]">Freq (Hz)</span>
                  <input type="number" min="20" max="20000" value="${band.frequency}" class="band-freq-num font-mono-num w-20 bg-[#FBF9F5] border border-[#DED8CC] rounded-md px-1.5 py-0.5 text-right text-sm font-bold text-[#1E1D1A]" />
                </div>
                <input type="range" min="0" max="1000" value="${Math.round(freqToNormX(band.frequency) * 1000)}" class="band-freq-rng w-full" />
              </div>

              <!-- Gain (3 cols) -->
              <div class="sm:col-span-3 flex flex-col gap-1">
                <div class="flex items-center justify-between text-xs">
                  <span class="font-semibold text-[#5C5852]">Gain (dB)</span>
                  <input type="number" min="${-BAND_GAIN_LIMIT_DB}" max="${BAND_GAIN_LIMIT_DB}" step="0.1" value="${band.gain}" ${isPass ? 'disabled' : ''} class="band-gain-num font-mono-num w-16 bg-[#FBF9F5] border border-[#DED8CC] rounded-md px-1.5 py-0.5 text-right text-sm font-bold text-[#1E1D1A] disabled:opacity-40" />
                </div>
                <input type="range" min="${-BAND_GAIN_LIMIT_DB}" max="${BAND_GAIN_LIMIT_DB}" step="0.1" value="${band.gain}" ${isPass ? 'disabled' : ''} class="band-gain-rng w-full" />
              </div>

              <!-- Q Factor & Delete (3 cols) -->
              <div class="sm:col-span-3 flex items-center gap-2.5">
                <div class="flex-1 flex flex-col gap-1">
                  <div class="flex items-center justify-between text-xs">
                    <span class="font-semibold text-[#5C5852]">Q</span>
                    <input type="number" min="0.1" max="18" step="0.05" value="${band.Q}" class="band-q-num font-mono-num w-16 bg-[#FBF9F5] border border-[#DED8CC] rounded-md px-1.5 py-0.5 text-right text-sm font-bold text-[#1E1D1A]" />
                  </div>
                  <input type="range" min="0.1" max="12" step="0.05" value="${band.Q}" class="band-q-rng w-full" />
                </div>
                <button type="button" class="band-del-btn p-2 rounded-lg text-[#5C5852] hover:text-[#C84B31] hover:bg-[#EFEAE1] transition cursor-pointer shrink-0" title="Remove Filter Band">
                  ✕
                </button>
              </div>
            </div>
            ${band.rationale ? `<div class="mt-2 pt-2 border-t border-[#EFEAE1] text-xs font-medium text-[#5C5852]">${escapeHtml(band.rationale)}</div>` : ''}
          `;

          row.addEventListener('click', (ev) => {
            if (['INPUT', 'SELECT', 'BUTTON'].includes(ev.target.tagName)) return;
            state.selectedBandId = band.id;
            renderBandsTable();
            updateActiveBandPillUi();
          });

          row.querySelector('.band-enable-chk').addEventListener('change', (ev) => {
            pushEqHistory();
            band.enabled = ev.target.checked;
            syncWebAudioBiquadNodes();
            renderBandsTable();
          });

          row.querySelector('.band-type-sel').addEventListener('change', (ev) => {
            pushEqHistory();
            band.filterType = ev.target.value;
            if (band.filterType === 'lowpass' || band.filterType === 'highpass') band.gain = 0;
            syncWebAudioBiquadNodes();
            renderBandsTable();
          });

          const fNum = row.querySelector('.band-freq-num');
          const fRng = row.querySelector('.band-freq-rng');
          fNum.addEventListener('input', (ev) => {
            beginManualEdit();
            band.frequency = Math.max(20, Math.min(20000, Math.round(Number(ev.target.value) || 20)));
            fRng.value = Math.round(freqToNormX(band.frequency) * 1000);
            syncWebAudioBiquadNodes();
          });
          fRng.addEventListener('input', (ev) => {
            beginManualEdit();
            band.frequency = Math.round(normXToFreq(Number(ev.target.value) / 1000));
            fNum.value = band.frequency;
            syncWebAudioBiquadNodes();
          });

          const gNum = row.querySelector('.band-gain-num');
          const gRng = row.querySelector('.band-gain-rng');
          gNum.addEventListener('input', (ev) => {
            beginManualEdit();
            band.gain = Math.max(-BAND_GAIN_LIMIT_DB, Math.min(BAND_GAIN_LIMIT_DB, parseFloat(ev.target.value) || 0));
            gRng.value = band.gain;
            syncWebAudioBiquadNodes();
          });
          gRng.addEventListener('input', (ev) => {
            beginManualEdit();
            band.gain = parseFloat(ev.target.value);
            gNum.value = band.gain;
            syncWebAudioBiquadNodes();
          });

          const qNum = row.querySelector('.band-q-num');
          const qRng = row.querySelector('.band-q-rng');
          qNum.addEventListener('input', (ev) => {
            beginManualEdit();
            band.Q = Math.max(0.1, Math.min(18.0, parseFloat(ev.target.value) || 0.71));
            qRng.value = band.Q;
            syncWebAudioBiquadNodes();
          });
          qRng.addEventListener('input', (ev) => {
            beginManualEdit();
            band.Q = parseFloat(ev.target.value);
            qNum.value = band.Q;
            syncWebAudioBiquadNodes();
          });

          row.querySelector('.band-del-btn').addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (state.bands.length <= 1) return;
            pushEqHistory();
            state.bands = state.bands.filter((b) => b.id !== band.id);
            if (state.selectedBandId === band.id) state.selectedBandId = state.bands[0].id;
            syncWebAudioBiquadNodes();
            renderBandsTable();
          });

          container.appendChild(row);
        });
      }

      // Single error score shown above the octave bars. If index.html already has an element with
      // id="rmsScoreBox" it is used as-is; otherwise one is created just above the bars.
      function ensureRmsScoreBox() {
        let box = document.getElementById('rmsScoreBox');
        if (box) return box;
        const grid = document.getElementById('telemetryGrid');
        if (!grid || !grid.parentElement) return null;
        box = document.createElement('div');
        box.id = 'rmsScoreBox';
        box.className = 'w-full flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-2';
        box.style.flex = '0 0 100%';
        grid.insertAdjacentElement('beforebegin', box);
        return box;
      }

      function renderRmsScore() {
        const box = ensureRmsScoreBox();
        if (!box) return;
        const label = 'RMS error vs target, 100 Hz\u201310 kHz';
        if (state.targetCurveKey === 'none') {
          box.innerHTML = `<span class="text-xs font-bold text-[#5C5852]">${label}</span><span class="text-xs font-semibold text-[#57534E]">Pick a target to see the score</span>`;
          box.title = '';
          return;
        }
        const r = rmsDeviationDb(LOG_FREQS, stockIemSplArray, compositeEqDbArray, targetSplArray);
        if (!r) { box.innerHTML = ''; return; }
        // Show one decimal and derive the change from the rounded numbers so the line always adds up.
        const b = Math.round(r.before * 10) / 10;
        const a = Math.round(r.after * 10) / 10;
        const d = Math.round((a - b) * 10) / 10;
        const color = d <= -0.1 ? '#1D5B4C' : (d >= 0.1 ? '#C83E2B' : '#57534E');
        const dTxt = d === 0 ? 'no change' : `${d > 0 ? '+' : '\u2212'}${Math.abs(d).toFixed(1)} dB`;
        box.innerHTML =
          `<span class="text-xs font-bold text-[#5C5852]">${label}</span>` +
          `<span class="font-mono-num text-lg font-bold" style="color:#57534E">${b.toFixed(1)}</span>` +
          `<span class="text-sm font-bold text-[#8A857B]">\u2192</span>` +
          `<span class="font-mono-num text-lg font-bold" style="color:${color}">${a.toFixed(1)} dB</span>` +
          `<span class="text-xs font-bold" style="color:${color}">${dTxt}</span>`;
        box.title =
          `Root-mean-square gap between the IEM and the target from 100 Hz to 10 kHz, before and after the EQ ` +
          `(${r.before.toFixed(2)} dB \u2192 ${r.after.toFixed(2)} dB). Every octave counts equally. ` +
          `Both curves are matched at ${state.normFreqHz === 1000 ? '1 kHz' : '500 Hz'}, so changing that switch changes the score. Lower is better; 0 is a perfect match.`;
      }

      function renderTelemetryMatrix() {
        const grid = document.getElementById('telemetryGrid');
        const sub = document.getElementById('telemetrySubtitle');
        if (!grid) return;
        renderRmsScore();

        const iemName = state.selectedIemKey === 'custom'
          ? state.customIemName
          : (BUILTIN_IEM_PROFILES[state.selectedIemKey]?.name || 'IEM');
        if (sub) sub.textContent = `${iemName} vs ${getTargetLabel()}`;

        grid.innerHTML = '';
        ISO_OCTAVES.forEach((oct) => {
          let idx = 0;
          let minD = Infinity;
          for (let i = 0; i < NUM_FREQ_POINTS; i++) {
            const d = Math.abs(LOG_FREQS[i] - oct.freq);
            if (d < minD) { minD = d; idx = i; }
          }
          const errDb = (stockIemSplArray[idx] + compositeEqDbArray[idx]) - targetSplArray[idx];
          const pct = Math.min(100, Math.max(15, Math.abs(errDb) * 9 + 15));
          const color = Math.abs(errDb) < 1.2 ? '#1D5B4C' : (errDb > 0 ? '#C83E2B' : '#235789');

          const col = document.createElement('div');
          col.className = 'flex flex-col items-center justify-end h-full gap-1';
          col.title = `${oct.label} Hz: ${errDb > 0 ? '+' : ''}${errDb.toFixed(1)} dB vs Target`;
          col.innerHTML = `
            <div class="w-full rounded-t transition-all duration-200" style="height:${pct}%; background-color:${color}"></div>
            <span class="font-mono-num text-[12px] font-bold text-[#57534E] leading-none">${oct.label}</span>
          `;
          grid.appendChild(col);
        });
      }

      function getEqualizerApoString() {
        const iemName = state.selectedIemKey === 'custom'
          ? state.customIemName
          : (BUILTIN_IEM_PROFILES[state.selectedIemKey]?.name || 'Custom');
        const lines = [
          `# SonaDSP Parametric EQ Profile`,
          `# Model: ${iemName} | Target: ${getTargetLabel()} (Tilt ${state.targetTiltDbPerOct} dB/oct, Bass +${state.targetBassShelfDb} dB)`,
          `Preamp: ${state.preampDb.toFixed(1)} dB`
        ];
        state.bands.forEach((b, i) => {
          const ft = FILTER_TYPES.find((t) => t.value === b.filterType) || FILTER_TYPES[0];
          const onOff = b.enabled ? 'ON' : 'OFF';
          const pass = b.filterType === 'lowpass' || b.filterType === 'highpass';
          const gain = pass ? '' : ` Gain ${b.gain.toFixed(1)} dB`;
          lines.push(`Filter ${i + 1}: ${onOff} ${ft.apo} Fc ${Math.round(b.frequency)} Hz${gain} Q ${b.Q.toFixed(2)}`);
        });
        return lines.join('\n');
      }

      function updateApoPreviewUi() {
        const pre = document.getElementById('apoLivePreview');
        if (pre) pre.textContent = getEqualizerApoString();
      }

      // ====================================================================
      // 11. AI CONTROLLER EXECUTION
      // ====================================================================
      // Distance between (stock + EQ) and the target over 100 Hz - 10 kHz, at the plotted sample rate.
      function errorVsTargetRms(bands) {
        const sr = currentSampleRate();
        const trig = getGridTrig(sr);
        const eq = new Float64Array(NUM_FREQ_POINTS);
        const tmp = new Float64Array(NUM_FREQ_POINTS);
        for (const b of bands) {
          if (!b.enabled) continue;
          writeBandMagnitudeDb(tmp, b, sr, trig);
          for (let i = 0; i < eq.length; i++) eq[i] += tmp[i];
        }
        let s = 0, c = 0;
        for (let i = 0; i < NUM_FREQ_POINTS; i++) {
          const f = LOG_FREQS[i];
          if (f < 100 || f > 10000) continue;
          const e = stockIemSplArray[i] + eq[i] - targetSplArray[i];
          s += e * e; c++;
        }
        return Math.sqrt(s / Math.max(1, c));
      }

      let aiRun = null; // the model request in flight, if any
      const AI_TIMEOUT_MS = 45000;

      async function runAiController() {
        const btn = document.getElementById('btnRunAiController');
        const label = document.getElementById('aiBtnLabel');
        const summaryEl = document.getElementById('aiSummaryText');
        const idleLabel = 'Generate & Apply Parametric EQ';

        // A second click while the model is thinking cancels that request.
        if (aiRun) { aiRun.cancelled = true; aiRun.controller.abort(); return; }

        const promptText = document.getElementById('aiPromptInput').value.trim().slice(0, 600);
        recomputeAcousticCurves();
        const errBefore = errorVsTargetRms(state.bands);

        btn.disabled = true;
        label.textContent = 'Computing Parametric Biquad Filters...';

        try {
          const octaveDeltas = ISO_OCTAVES.map((oct) => {
            let idx = 0, minD = Infinity;
            for (let i = 0; i < NUM_FREQ_POINTS; i++) {
              const d = Math.abs(LOG_FREQS[i] - oct.freq);
              if (d < minD) { minD = d; idx = i; }
            }
            const delta = Number((stockIemSplArray[idx] - targetSplArray[idx]).toFixed(1));
            return `${oct.label}Hz:${delta > 0 ? '+' : ''}${delta}dB`;
          }).join(', ');
          const ltasSummary = state.ltasBands.map((b) => `${b.label}Hz:${b.db}dB`).join(', ');

          let aiResult = null;
          let notice = '';

          if (state.apiKey.trim()) {
            const run = { controller: new AbortController(), cancelled: false };
            aiRun = run;
            label.textContent = 'Asking the model... (click to cancel)';
            btn.disabled = false;
            const timer = setTimeout(() => run.controller.abort(), AI_TIMEOUT_MS);
            try {
              const messages = [
                {
                  role: 'system',
                  content: 'You are an expert acoustic DSP engineer. Return ONLY valid JSON with keys: {"acousticAnalysis": string, "recommendedPreampDb": number, "bands": [{"frequency": number, "gain": number, "Q": number, "filterType": "peaking"|"lowshelf"|"highshelf"|"lowpass"|"highpass", "rationale": string}]}.'
                },
                {
                  role: 'user',
                  // JSON.stringify keeps quotes and newlines in the user's text from breaking out of the field.
                  content: `User Prompt: ${JSON.stringify(promptText)}\nTarget: ${getTargetLabel()} (Tilt: ${state.targetTiltDbPerOct} dB/oct, Bass Shelf: +${state.targetBassShelfDb} dB)\nIEM vs Target Error by Octave: [${octaveDeltas}]\nLoaded Track LTAS: [${ltasSummary}]`
                }
              ];
              const resp = await fetch(state.apiEndpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${state.apiKey.trim()}` },
                body: JSON.stringify({ model: state.modelId, messages, temperature: 0.2, max_tokens: 4096 }),
                signal: run.controller.signal
              });
              if (!resp.ok) {
                const errText = await resp.text();
                throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 200)}`);
              }
              const data = await resp.json();
              let raw = data.choices?.[0]?.message?.content || '';
              raw = raw.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```json|```/g, '').trim();
              const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
              if (start < 0 || end < start) throw new Error('the reply was not JSON');
              const parsed = JSON.parse(raw.slice(start, end + 1));
              const { bands, dropped } = sanitizeAiBands(parsed.bands, {
                types: FILTER_TYPES.map((t) => t.value), maxBands: EQ_MAX_BANDS, gainLimit: BAND_GAIN_LIMIT_DB
              });
              if (!bands.length) throw new Error('the model returned no usable filters');
              const said = typeof parsed.acousticAnalysis === 'string' && parsed.acousticAnalysis.trim()
                ? parsed.acousticAnalysis.trim().slice(0, 1500) : 'Model-generated parametric EQ.';
              aiResult = { acousticAnalysis: said + (dropped ? ` (${dropped} invalid filter${dropped === 1 ? '' : 's'} from the model ignored.)` : ''), bands };
            } catch (err) {
              if (run.cancelled) { showToast('Cancelled'); return; }
              if (err && err.name === 'AbortError') notice = `The model did not answer within ${AI_TIMEOUT_MS / 1000} seconds.`;
              else if (err && err.name === 'TypeError') notice = 'The model endpoint could not be reached (network error, or the server blocks browser requests).';
              else notice = `The model request failed: ${err && err.message ? err.message : err}.`;
              if (!state.useFallback) {
                summaryEl.textContent = `${notice} Enable the built-in solver fallback in AI Config to use it automatically.`;
                return;
              }
            } finally {
              clearTimeout(timer);
              aiRun = null;
              btn.disabled = true;
              label.textContent = 'Computing Parametric Biquad Filters...';
            }
          }

          if (!aiResult) {
            // Offline path: read the prompt, shape the target accordingly, then fit it with the AutoEQ solver.
            const intent = parsePromptIntent(promptText);
            const { bands: fitted } = await computeAutoEqFit(intent.shaping);
            const iemTitle = state.selectedIemKey === 'custom'
              ? state.customIemName
              : (BUILTIN_IEM_PROFILES[state.selectedIemKey]?.name || 'Selected IEM');
            let text = `Fitted ${fitted.length} band${fitted.length === 1 ? '' : 's'} for ${iemTitle} to ${getTargetLabel()}`;
            text += intent.understood.length ? `, shaped by your request: ${intent.understood.join('; ')}.` : '.';
            if (promptText && !intent.understood.length) text += ' No tonal request was recognized in your prompt, so this is a plain target match. Try something like "less harsh at 4.5 kHz, warmer bass".';
            if (intent.unrecognized.length) text += ` Not understood: ${intent.unrecognized.map((c) => `"${c}"`).join(', ')}.`;
            if (notice) text = `${notice} Used the built-in solver instead. ${text}`;
            aiResult = { acousticAnalysis: text, bands: fitted };
          }

          pushEqHistory();
          state.bands = aiResult.bands.slice(0, EQ_MAX_BANDS).map((b, i) => ({
            id: `ai_${i + 1}_${Date.now()}`,
            enabled: true,
            filterType: b.filterType,
            frequency: b.frequency,
            gain: b.gain,
            Q: b.Q,
            rationale: b.rationale || 'AI parametric filter'
          }));
          state.selectedBandId = state.bands[0]?.id || 'b1';
          state.isEqActive = true;
          updateAbButtonUi();
          syncWebAudioBiquadNodes();
          renderBandsTable();
          const errAfter = errorVsTargetRms(state.bands);
          summaryEl.textContent = `${aiResult.acousticAnalysis} Distance from target: ${errBefore.toFixed(1)} to ${errAfter.toFixed(1)} dB RMS (100 Hz-10 kHz).`;
          showToast('Applied new AI parametric EQ curve');
        } catch (err) {
          console.error('[AI] failed', err);
          summaryEl.textContent = `Could not generate EQ: ${err && err.message ? err.message : err}`;
        } finally {
          aiRun = null;
          btn.disabled = false;
          label.textContent = idleLabel;
        }
      }

      // ====================================================================
      // 11b. UNDO HISTORY
      // pushEqHistory(): snapshot the bands before a discrete action (AI/AutoEQ/import/add/invert/...).
      // beginManualEdit(): same, but coalesces a burst of slider/number/wheel edits into one undo step.
      // ====================================================================
      const EQ_HISTORY_MAX = 30;
      const MANUAL_EDIT_COALESCE_MS = 700;
      let lastManualEditTs = 0;

      function updateUndoButtonUi() {
        document.getElementById('btnUndoAiEq')?.classList.toggle('hidden', state.history.length === 0);
      }

      function pushEqHistory() {
        state.history.push(JSON.parse(JSON.stringify(state.bands)));
        if (state.history.length > EQ_HISTORY_MAX) state.history.shift();
        lastManualEditTs = 0; // the next manual tweak starts a fresh undo step
        updateUndoButtonUi();
      }

      function beginManualEdit() {
        const now = Date.now();
        if (now - lastManualEditTs > MANUAL_EDIT_COALESCE_MS) pushEqHistory();
        lastManualEditTs = now;
      }

      function undoEq() {
        if (state.history.length === 0) {
          showToast('Nothing to undo');
          return;
        }
        state.bands = state.history.pop();
        if (!state.bands.some((b) => b.id === state.selectedBandId)) {
          state.selectedBandId = state.bands[0]?.id || '';
        }
        lastManualEditTs = 0;
        updateUndoButtonUi();
        syncWebAudioBiquadNodes();
        renderBandsTable();
        const left = state.history.length;
        showToast(left > 0 ? `Undid last change (${left} more available)` : 'Undid last change');
      }

      // ====================================================================
      // 12. UI EVENT LISTENERS & INITIALIZATION
      // ====================================================================
      function updateAbButtonUi() {
        const btn = document.getElementById('btnAbToggle');
        const dot = document.getElementById('abDot');
        const txt = document.getElementById('abText');
        if (state.isEqActive) {
          btn.className = 'flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold bg-[#2E644C] text-[#FBF9F5] border border-[#214B38] shadow-2xs transition cursor-pointer';
          dot.className = 'w-2.5 h-2.5 rounded-full bg-[#A7F3D0]';
          txt.textContent = 'EQ Active [A]';
        } else {
          btn.className = 'flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold bg-[#EFEAE1] text-[#5C5852] border border-[#DED8CC] transition cursor-pointer';
          dot.className = 'w-2.5 h-2.5 rounded-full bg-[#857F75]';
          txt.textContent = 'Bypass Flat [B]';
        }
      }

      // AutoEq Searchable Combobox Popover Toggle
      document.getElementById('btnToggleAutoEqPopover')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const pop = document.getElementById('autoEqPopover');
        pop.classList.toggle('hidden');
        if (!pop.classList.contains('hidden')) {
          document.getElementById('autoEqLiveSearchInput')?.focus();
          if (!state.autoEqLoaded) fetchFullAutoEqMasterIndex();
        }
      });

      document.getElementById('btnCloseAutoEqPopover')?.addEventListener('click', () => {
        document.getElementById('autoEqPopover')?.classList.add('hidden');
      });

      document.addEventListener('click', (e) => {
        const pop = document.getElementById('autoEqPopover');
        const trigger = document.getElementById('btnToggleAutoEqPopover');
        if (pop && !pop.classList.contains('hidden') && !pop.contains(e.target) && !trigger.contains(e.target)) {
          pop.classList.add('hidden');
        }
      });

      document.getElementById('btnPlayPause').addEventListener('click', togglePlayPause);

      document.getElementById('seekSlider').addEventListener('input', (e) => {
        const t = parseFloat(e.target.value);
        pauseOffset = t;
        document.getElementById('timeCurrent').textContent = formatTime(t);
        if (state.isPlaying) startAudioPlayback(t);
      });

      document.getElementById('btnSourceSynth').addEventListener('click', () => {
        const ctx = ensureAudioEngine();
        audioBuffer = createSynthesizedAudioBuffer(ctx, 'synth');
        state.audioSourceType = 'synth';
        state.fileName = 'Reference Groove (Built-in)';
        resetAbLoop();
        state.duration = audioBuffer.duration;
        state.ltasBands = computeBufferLTAS(audioBuffer);
        document.getElementById('audioSourceLabel').textContent = state.fileName;
        document.getElementById('btnSourceSynth').className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#1E1D1A] text-[#FBF9F5] transition cursor-pointer';
        document.getElementById('btnSourcePink').className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#FBF9F5] text-[#5C5852] hover:text-[#1E1D1A] border border-[#DED8CC] transition cursor-pointer';
        updateTransportDurationUi();
        if (state.isPlaying) startAudioPlayback(0);
        renderGeneratedAudioMetadataUi('Generated audio \u00b7 Reference groove');
        showToast('Switched to Reference Synth Groove');
      });

      document.getElementById('btnSourcePink').addEventListener('click', () => {
        const ctx = ensureAudioEngine();
        audioBuffer = createSynthesizedAudioBuffer(ctx, 'pink');
        state.audioSourceType = 'pink';
        state.fileName = 'Pink Noise (Calibrated)';
        resetAbLoop();
        state.duration = audioBuffer.duration;
        state.ltasBands = computeBufferLTAS(audioBuffer);
        document.getElementById('audioSourceLabel').textContent = state.fileName;
        document.getElementById('btnSourcePink').className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#1E1D1A] text-[#FBF9F5] transition cursor-pointer';
        document.getElementById('btnSourceSynth').className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#FBF9F5] text-[#5C5852] hover:text-[#1E1D1A] border border-[#DED8CC] transition cursor-pointer';
        updateTransportDurationUi();
        if (state.isPlaying) startAudioPlayback(0);
        renderGeneratedAudioMetadataUi('Generated audio \u00b7 Pink noise');
        showToast('Switched to Calibrated Pink Noise');
      });

      document.getElementById('btnLoadAudioFile').addEventListener('click', () => {
        document.getElementById('audioFileInput').click();
      });

      document.getElementById('audioFileInput').addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        await loadAudioFile(file);
        e.target.value = ''; // allow re-selecting the same file
      });

      // ---- A-B loop buttons ----
      document.getElementById('btnLoopA').addEventListener('click', () => setLoopPoint('a'));
      document.getElementById('btnLoopB').addEventListener('click', () => setLoopPoint('b'));
      document.getElementById('btnLoopToggle').addEventListener('click', toggleLoop);
      document.getElementById('btnLoopClear').addEventListener('click', clearLoop);

      window.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
        if (e.key === '[') setLoopPoint('a');
        else if (e.key === ']') setLoopPoint('b');
        else if (e.key.toLowerCase() === 'l') toggleLoop();
      });

      // ---- Drag & drop audio anywhere on the page ----
      const AUDIO_EXT_RE = /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|aif|aiff|weba)$/i;
      const dropOverlay = document.getElementById('audioDropOverlay');
      let dragDepth = 0;

      function dragHasFiles(e) {
        return !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
      }
      function isAudioFile(f) {
        return (f.type && f.type.startsWith('audio/')) || AUDIO_EXT_RE.test(f.name);
      }
      function setDropOverlay(on) {
        dropOverlay.classList.toggle('active', on);
      }

      window.addEventListener('dragenter', (e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        dragDepth++;
        setDropOverlay(true);
      });
      window.addEventListener('dragover', (e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault(); // required so the browser allows the drop
        e.dataTransfer.dropEffect = 'copy';
      });
      window.addEventListener('dragleave', (e) => {
        if (!dragHasFiles(e)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) setDropOverlay(false);
      });
      window.addEventListener('drop', async (e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault(); // stop the browser from navigating to the dropped file
        dragDepth = 0;
        setDropOverlay(false);
        const file = Array.from(e.dataTransfer.files).find(isAudioFile);
        if (!file) {
          showToast('Drop an audio file (MP3, WAV, FLAC, OGG, M4A, OPUS)');
          return;
        }
        await loadAudioFile(file);
      });

      // Preamp & A/B Toggle
      const AUTO_PREAMP_ON_CLASS = 'px-2.5 py-1 rounded-md text-[14px] font-bold bg-[#1D5B4C] text-[#FFFDF9] cursor-pointer';
      const AUTO_PREAMP_OFF_CLASS = 'px-2.5 py-1 rounded-md text-[14px] font-bold bg-[#E5E0D5] text-[#57534E] cursor-pointer';

      document.getElementById('preampSlider').addEventListener('input', (e) => {
        state.autoPreamp = false;
        state.preampDb = parseFloat(e.target.value);
        document.getElementById('btnAutoPreamp').className = AUTO_PREAMP_OFF_CLASS;
        document.getElementById('preampReadout').textContent = `${state.preampDb > 0 ? '+' : ''}${state.preampDb.toFixed(1)} dB`;
        syncWebAudioBiquadNodes();
      });

      document.getElementById('btnAutoPreamp').addEventListener('click', () => {
        state.autoPreamp = !state.autoPreamp;
        document.getElementById('btnAutoPreamp').className = state.autoPreamp
          ? AUTO_PREAMP_ON_CLASS
          : AUTO_PREAMP_OFF_CLASS;
        syncWebAudioBiquadNodes();
      });

      document.getElementById('btnAbToggle').addEventListener('click', () => {
        state.isEqActive = !state.isEqActive;
        updateAbButtonUi();
        syncWebAudioBiquadNodes();
      });

      window.addEventListener('keydown', (e) => {
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
        if (e.key.toLowerCase() === 'b') {
          state.isEqActive = !state.isEqActive;
          updateAbButtonUi();
          syncWebAudioBiquadNodes();
        }
      });

      // Built-In IEM Selector & AutoEq Live Search Listeners
      document.getElementById('iemSelect').addEventListener('change', (e) => {
        state.selectedIemKey = e.target.value;
        if (state.selectedIemKey !== 'custom') {
          state.activeAutoEqEntry = null; state.activeSquigEntry = null;
          document.getElementById('btnLoadOfficialAutoEqPeq')?.classList.add('hidden');
          const label = e.target.options[e.target.selectedIndex].text;
          document.getElementById('activeIemTitleBadge').textContent = label;
          showToast(
            BUILTIN_IEM_PROFILES[state.selectedIemKey] && state.selectedIemKey !== 'flat_none'
              ? `Selected ${label}. Approximate curve, not a measurement: use AutoEq search for real data.`
              : `Selected ${label}`
          );
        }
        syncWebAudioBiquadNodes();
      });

      document.getElementById('autoEqLiveSearchInput').addEventListener('input', () => {
        renderAutoEqSearchResults();
      });

      document.getElementById('sourceFilterSelect').addEventListener('change', () => {
        renderAutoEqSearchResults();
      });

      document.getElementById('btnLoadOfficialAutoEqPeq').addEventListener('click', () => {
        if (state.activeAutoEqEntry) {
          fetchOfficialAutoEqParametricTxt(state.activeAutoEqEntry);
        }
      });

      // Target Curve, Target Tilt (dB/oct), Bass Shelf (dB), and Normalization
      document.getElementById('targetSelect').addEventListener('change', (e) => {
        state.targetCurveKey = e.target.value;
        const defaults = getTargetDefaults(state.targetCurveKey);
        if (defaults) {
          state.targetTiltDbPerOct = defaults.tilt;
          state.targetBassShelfDb = defaults.bass;
        }
        syncTargetSlidersUi();
        syncWebAudioBiquadNodes();
      });

      document.getElementById('tiltSlider').addEventListener('input', (e) => {
        state.targetTiltDbPerOct = parseFloat(e.target.value);
        syncTargetSlidersUi();
        syncWebAudioBiquadNodes();
      });

      document.getElementById('bassShelfSlider').addEventListener('input', (e) => {
        state.targetBassShelfDb = parseFloat(e.target.value);
        syncTargetSlidersUi();
        syncWebAudioBiquadNodes();
      });

      // Resets tilt & bass shelf to the defaults of whichever target is currently selected
      document.getElementById('btnResetTargetMods').addEventListener('click', () => {
        const defaults = getTargetDefaults(state.targetCurveKey);
        if (!defaults) return;
        state.targetTiltDbPerOct = defaults.tilt;
        state.targetBassShelfDb = defaults.bass;
        syncTargetSlidersUi();
        syncWebAudioBiquadNodes();
        showToast(`Reset tilt (${defaults.tilt} dB/oct) & bass shelf (${defaults.bass} dB) to ${getTargetLabel()} defaults`);
      });

      const NORM_ACTIVE_CLASS = 'px-3 py-1.5 rounded-lg font-mono-num text-[14px] font-bold bg-[#181715] text-[#FFFDF9] cursor-pointer';
      const NORM_INACTIVE_CLASS = 'px-3 py-1.5 rounded-lg font-mono-num text-[14px] font-bold text-[#57534E] hover:text-[#181715] cursor-pointer';

      function setNormalizationFreq(hz) {
        state.normFreqHz = hz;
        document.getElementById('btnNorm500').className = hz === 500 ? NORM_ACTIVE_CLASS : NORM_INACTIVE_CLASS;
        document.getElementById('btnNorm1000').className = hz === 1000 ? NORM_ACTIVE_CLASS : NORM_INACTIVE_CLASS;
        syncWebAudioBiquadNodes();
      }

      document.getElementById('btnNorm500').addEventListener('click', () => setNormalizationFreq(500));
      document.getElementById('btnNorm1000').addEventListener('click', () => setNormalizationFreq(1000));

      document.getElementById('btnAutoEqToTarget').addEventListener('click', runAutoEqSolverToCurrentTarget);

      // Live FFT Controls
      document.getElementById('chkShowFft').addEventListener('change', (e) => {
        state.showLiveFft = e.target.checked;
      });

      document.getElementById('fftGainSlider').addEventListener('input', (e) => {
        state.fftGainOffsetDb = Number(e.target.value);
        document.getElementById('fftGainReadout').textContent = `+${state.fftGainOffsetDb}dB`;
      });

      // Import Custom FR (.txt / .csv)
      document.getElementById('btnImportFrFile').addEventListener('click', () => {
        document.getElementById('frFileInput').click();
      });

      document.getElementById('frFileInput').addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const text = await file.text();
        const curve = parseMeasurementTextToCurve(text);
        if (!curve) {
          showToast('Could not parse FR file (expected freq, dB rows)');
          return;
        }
        state.customIemCurve = curve;
        state.customIemName = file.name.replace(/\.(txt|csv)$/i, '');
        state.selectedIemKey = 'custom';
        state.activeAutoEqEntry = null; state.activeSquigEntry = null;
        document.getElementById('btnLoadOfficialAutoEqPeq')?.classList.add('hidden');

        const sel = document.getElementById('iemSelect');
        let customOpt = sel.querySelector('option[value="custom"]');
        if (!customOpt) {
          customOpt = document.createElement('option');
          customOpt.value = 'custom';
          sel.prepend(customOpt);
        }
        customOpt.textContent = `Imported: ${state.customIemName}`;
        sel.value = 'custom';
        document.getElementById('activeIemTitleBadge').textContent = state.customIemName;
        syncWebAudioBiquadNodes();
        showToast(`Imported FR curve: ${state.customIemName}`);
      });

      // Band Table Action Buttons
      document.getElementById('btnAddBand').addEventListener('click', () => {
        if (state.bands.length >= 10) return;
        const defaultFreqs = [60, 150, 350, 800, 1600, 3000, 4800, 7500, 10500, 14000];
        const newBand = {
          id: `b_${Date.now()}`,
          enabled: true,
          filterType: 'peaking',
          frequency: defaultFreqs[state.bands.length] || 1000,
          gain: 0.0,
          Q: 1.41,
          rationale: 'Manual parametric filter band'
        };
        pushEqHistory();
        state.bands.push(newBand);
        state.selectedBandId = newBand.id;
        syncWebAudioBiquadNodes();
        renderBandsTable();
      });

      document.getElementById('btnInvertBands').addEventListener('click', () => {
        pushEqHistory();
        state.bands.forEach((b) => { b.gain = Number((-b.gain).toFixed(1)); });
        syncWebAudioBiquadNodes();
        renderBandsTable();
        showToast('Inverted all filter gains');
      });

      document.getElementById('btnResetBands').addEventListener('click', () => {
        pushEqHistory();
        state.bands.forEach((b) => { b.gain = 0.0; });
        syncWebAudioBiquadNodes();
        renderBandsTable();
        showToast('Reset all filter gains to 0.0 dB');
      });

      // AI Controller & Quick Prompts
      document.querySelectorAll('.quick-prompt-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          document.getElementById('aiPromptInput').value = btn.getAttribute('data-prompt');
        });
      });

      document.getElementById('btnRunAiController').addEventListener('click', runAiController);

      document.getElementById('btnUndoAiEq').addEventListener('click', undoEq);

      // Ctrl/Cmd+Z undoes the last EQ change (ignored while typing in a text/number field,
      // where it should keep its normal text-undo meaning).
      window.addEventListener('keydown', (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
        if (e.key.toLowerCase() !== 'z') return;
        const el = document.activeElement;
        const tag = el?.tagName;
        // Sliders and checkboxes keep focus after use, so only real text entry is excluded.
        const typing = tag === 'TEXTAREA' || tag === 'SELECT' ||
          (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(el.type));
        if (typing || state.history.length === 0) return;
        e.preventDefault();
        undoEq();
      });

      // Optional FR Graph Screenshot Upload
      document.getElementById('graphDropzone').addEventListener('click', () => {
        document.getElementById('graphImgInput').click();
      });

      document.getElementById('graphImgInput').addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
          state.uploadedGraphDataUrl = ev.target.result;
          const img = document.getElementById('graphPreviewImg');
          img.src = state.uploadedGraphDataUrl;
          img.classList.remove('hidden');
          document.getElementById('graphDropPrompt').classList.add('hidden');
          document.getElementById('btnClearGraphImg').classList.remove('hidden');
        };
        reader.readAsDataURL(file);
      });

      document.getElementById('btnClearGraphImg').addEventListener('click', () => {
        state.uploadedGraphDataUrl = null;
        document.getElementById('graphPreviewImg').classList.add('hidden');
        document.getElementById('graphDropPrompt').classList.remove('hidden');
        document.getElementById('btnClearGraphImg').classList.add('hidden');
      });

      // Export & Import Actions
      function copyTextToClipboard(text) {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }

      document.getElementById('btnCopyApoInline').addEventListener('click', () => {
        copyTextToClipboard(getEqualizerApoString());
        showToast('Copied Equalizer APO config to clipboard');
      });

      document.getElementById('btnDownloadApoInline').addEventListener('click', () => {
        downloadBlobFile(getEqualizerApoString(), 'text/plain;charset=utf-8', `${exportFileStem()}_EQ.txt`);
      });

      const powerampExportButton = document.getElementById('btnDownloadPowerampInline');
      powerampExportButton.textContent = 'Poweramp / AutoEq (.txt)';
      powerampExportButton.title = 'AutoEq parametric text. In Poweramp, use Parametric mode and Presets > Import.';
      powerampExportButton.addEventListener('click', () => {
        try {
          const text = buildAutoEqParametricText(state.bands, state.preampDb);
          downloadBlobFile(text, 'text/plain;charset=utf-8', `${exportFileStem()}_ParametricEQ.txt`);
          showToast('Downloaded AutoEq .txt. In Poweramp, select Parametric mode, then Presets > Import and select the imported preset.');
        } catch (error) {
          showToast(error.message);
        }
      });

      // APO Import Modal
      document.getElementById('btnOpenApoModal').addEventListener('click', () => {
        const m = document.getElementById('modalApo');
        m.classList.remove('hidden');
        m.classList.add('flex');
      });

      document.getElementById('btnCloseApoModal').addEventListener('click', () => {
        const m = document.getElementById('modalApo');
        m.classList.add('hidden');
        m.classList.remove('flex');
      });

      document.getElementById('btnApplyApoImport').addEventListener('click', () => {
        // The pasted text is auto-detected: Equalizer APO, GraphicEQ, DSP JSON, Poweramp,
        // Easy Effects or CamillaDSP YAML all work here.
        const raw = document.getElementById('apoImportTextarea').value;
        // Keep the shared import report visible, including format-conversion warnings.
        importPresetText(raw, 'pasted text');
      });

      // AI Config Modal
      document.getElementById('btnOpenAiConfig').addEventListener('click', () => {
        const m = document.getElementById('modalAiConfig');
        m.classList.remove('hidden');
        m.classList.add('flex');
      });

      document.getElementById('btnCloseAiConfig').addEventListener('click', () => {
        const m = document.getElementById('modalAiConfig');
        m.classList.add('hidden');
        m.classList.remove('flex');
      });

      // The API key lives in memory only, unless the user ticks "Remember" (then it is kept in this browser's
      // localStorage, unencrypted). It is never part of the saved session, preset or share link.
      const API_KEY_STORAGE = 'sonadsp_apikey_v1';
      function persistApiKeyChoice() {
        const remember = document.getElementById('cfgRememberKey');
        try {
          if (remember && remember.checked && state.apiKey) localStorage.setItem(API_KEY_STORAGE, state.apiKey);
          else localStorage.removeItem(API_KEY_STORAGE);
        } catch (_) { /* storage unavailable: the key simply stays in memory */ }
      }

      function injectApiKeyRemember() {
        const input = document.getElementById('cfgApiKey');
        if (!input || document.getElementById('cfgRememberKey')) return;
        const label = document.createElement('label');
        label.className = 'flex items-start gap-2 mt-2 text-[11px] font-semibold text-[#5C5852] cursor-pointer';
        label.innerHTML = '<input id="cfgRememberKey" type="checkbox" class="mt-0.5" /><span>Remember the key on this device. It is stored unencrypted in this browser, so anyone using this browser profile could read it. Leave unticked on shared computers.</span>';
        input.insertAdjacentElement('afterend', label);
        let stored = '';
        try { stored = localStorage.getItem(API_KEY_STORAGE) || ''; } catch (_) { /* ignore */ }
        if (stored) {
          state.apiKey = stored;
          input.value = stored;
          document.getElementById('cfgRememberKey').checked = true;
        }
      }

      document.getElementById('btnSaveAiConfig').addEventListener('click', () => {
        state.apiEndpoint = document.getElementById('cfgEndpoint').value.trim();
        state.modelId = document.getElementById('cfgModel').value.trim();
        state.apiKey = document.getElementById('cfgApiKey').value.trim();
        persistApiKeyChoice();
        state.useFallback = document.getElementById('cfgFallback').checked;
        document.getElementById('modalAiConfig').classList.add('hidden');
        document.getElementById('modalAiConfig').classList.remove('flex');
        showToast('Saved AI Controller configuration');
      });

      // ====================================================================
      // 13. ADVANCED EXPORTS: CONVOLUTION IR (.wav), CAMILLADSP (.yml), DSP JSON
      // All three are rendered from the SAME computeBiquadCoeffs() the graph and the
      // AudioWorklet use, so shelf Q and linear-Q low/high-pass match what you see and hear.
      // (A native OfflineAudioContext + BiquadFilterNode chain would NOT: its shelves ignore Q
      // and its LP/HP read Q in dB.)
      // ====================================================================
      const EXPORT_SAMPLE_RATES = [44100, 48000, 96000];
      let exportSampleRate = 48000;


      function exportMeta() {
        const model = state.selectedIemKey === 'custom'
          ? state.customIemName
          : (BUILTIN_IEM_PROFILES[state.selectedIemKey]?.name || 'Custom');
        return { model, target: getTargetLabel() };
      }

      function exportFileStem() {
        const m = exportMeta();
        const raw = `SonaDSP_${m.model}`.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
        return raw.slice(0, 60) || 'SonaDSP_EQ';
      }

      function downloadBlobFile(data, mime, filename) {
        const blob = new Blob([data], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      function exportConvolutionWav() {
        const sr = exportSampleRate;
        const len = exportIrLength(sr);
        const ir = renderImpulseResponse(state.bands, state.preampDb, sr, len);
        const f32 = new Float32Array(len);
        for (let i = 0; i < len; i++) f32[i] = ir[i];
        const name = `${exportFileStem()}_${sr / 1000}k_IR.wav`;
        downloadBlobFile(encodeWavFloat32Mono(f32, sr), 'audio/wav', name);
        showToast(`Exported ${name} (${(len * 4 / 1024).toFixed(0)} KB, mono 32-bit float)`);
      }

      function exportCamillaYaml() {
        const name = `${exportFileStem()}_CamillaDSP.yml`;
        downloadBlobFile(buildCamillaYaml(state.bands, state.preampDb, exportSampleRate, exportMeta()), 'text/yaml;charset=utf-8', name);
        showToast(`Exported ${name}`);
      }

      function exportDspJson() {
        const name = `${exportFileStem()}_DSP.json`;
        const obj = buildDspJson(state.bands, state.preampDb, exportSampleRate, exportMeta());
        downloadBlobFile(JSON.stringify(obj, null, 2), 'application/json', name);
        showToast(`Exported ${name}`);
      }

      function exportEasyEffectsPreset() {
        const name = `${exportFileStem()}_EasyEffects.json`;
        const obj = buildEasyEffectsPreset(state.bands, state.preampDb);
        downloadBlobFile(JSON.stringify(obj, null, 2), 'application/json', name);
        showToast(`Exported ${name}. In Easy Effects, import it from the Presets menu.`);
      }

      // Wavelet names the imported profile after the file, so keep the name short and readable.
      function exportWaveletGraphicEq() {
        const name = `${exportFileStem()}_Wavelet.txt`;
        downloadBlobFile(buildWaveletGraphicEq(state.bands, state.preampDb, 48000), 'text/plain;charset=utf-8', name);
        showToast(`Exported ${name}. In Wavelet, open AutoEq and use Import.`);
      }

      // The export panel builds itself next to the existing export buttons, so no HTML change is needed.
      function injectAdvancedExportUi() {
        if (document.getElementById('advancedExportPanel')) return;
        const anchor = document.getElementById('btnDownloadPowerampInline')
          || document.getElementById('btnDownloadApoInline');
        const host = anchor ? anchor.parentElement : document.getElementById('apoLivePreview')?.parentElement;
        if (!host) return;

        const btn = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#EFEAE1] hover:bg-[#DED8CC] text-[#1E1D1A] border border-[#DED8CC] transition cursor-pointer';
        const panel = document.createElement('div');
        panel.id = 'advancedExportPanel';
        panel.className = 'w-full mt-3 pt-3 border-t border-[#DED8CC] flex flex-wrap items-center gap-2';
        panel.innerHTML = `
          <label class="flex items-center gap-1.5 text-xs font-semibold text-[#5C5852]">
            Sample rate
            <select id="exportSrSelect" class="bg-[#FBF9F5] border border-[#DED8CC] rounded-lg px-2 py-1 text-xs font-bold text-[#1E1D1A]">
              ${EXPORT_SAMPLE_RATES.map((r) => `<option value="${r}" ${r === exportSampleRate ? 'selected' : ''}>${r / 1000} kHz</option>`).join('')}
            </select>
          </label>
          <button type="button" id="btnExportIrWav" class="${btn}" title="Mono 32-bit float impulse response for Equalizer APO, CamillaDSP, Easy Effects and other convolvers">Convolution IR (.wav)</button>
          <button type="button" id="btnExportCamilla" class="${btn}" title="CamillaDSP v1+ config (edit the audio devices)">CamillaDSP (.yml)</button>
          <button type="button" id="btnExportDspJson" class="${btn}" title="Parameters + biquad coefficients as JSON">DSP JSON</button>
          <button type="button" id="btnExportEasyEffects" class="${btn}" title="Easy Effects (Linux / PipeWire) output preset. Import it from the Presets menu.">Easy Effects (.json)</button>
          <button type="button" id="btnExportWavelet" class="${btn}" title="127-band GraphicEQ line for Wavelet on Android (AutoEq tab, Import)">Wavelet GraphicEQ (.txt)</button>
        `;
        const strip = host.parentElement;
        strip.id = 'allExportsPanel';
        strip.className = 'pt-3 border-t border-[#EFEAE1] space-y-3';
        const label = strip.querySelector('span');
        if (label) label.textContent = 'Exports';
        panel.className = 'flex flex-wrap items-center gap-2';
        // All format buttons share one wrapping group; rate selection follows below.
        strip.append(panel);
        for (const button of Array.from(panel.querySelectorAll('button'))) host.append(button);
        document.getElementById('btnDownloadApoInline').textContent = 'Equalizer APO (.txt)';
        const preview = document.getElementById('apoLivePreview');
        if (preview) {
          const details = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = 'Preview Equalizer APO configuration';
          summary.className = 'text-xs font-semibold cursor-pointer';
          details.append(summary, preview);
          strip.append(details);
        }

        document.getElementById('exportSrSelect').addEventListener('change', (e) => {
          exportSampleRate = parseInt(e.target.value, 10) || 48000;
        });
        document.getElementById('btnExportIrWav').addEventListener('click', exportConvolutionWav);
        document.getElementById('btnExportCamilla').addEventListener('click', exportCamillaYaml);
        document.getElementById('btnExportDspJson').addEventListener('click', exportDspJson);
        document.getElementById('btnExportEasyEffects').addEventListener('click', exportEasyEffectsPreset);
        document.getElementById('btnExportWavelet').addEventListener('click', exportWaveletGraphicEq);
      }


      // ====================================================================
      // 13b. PRESET IMPORT
      //   Exact parameters:  SonaDSP DSP JSON, Equalizer APO, Poweramp, Easy Effects, CamillaDSP YAML
      //   Response curves:   Wavelet GraphicEQ, convolution WAV (re-fitted to parametric bands,
      //                      so these are approximate and say so)
      // The parsers below are pure (no DOM, no app state). Each returns
      //   { format, label, bands, preampDb, warnings, curve? }
      // preampDb is null when the file carries no preamp (the current preamp setting is kept).
      // `curve` ({ db }) is set instead of `bands` for the response-curve formats.
      // Nothing is dropped silently: every skipped, clamped or approximated item is a warning.
      // ====================================================================

      // ---------------------------------------------------------------- response curve -> bands
      // Used for GraphicEQ and convolution WAV. The curve includes any preamp, so it is split here:
      // the mean level over 200 Hz to 2 kHz becomes the preamp and the rest is fitted with bands.
      function fitCurveResultToBands(res) {
        const sr = currentSampleRate();
        const total = res.curve.db;
        let sum = 0, cnt = 0;
        for (let i = 0; i < LOG_FREQS.length; i++) {
          if (LOG_FREQS[i] >= 200 && LOG_FREQS[i] <= 2000) { sum += total[i]; cnt++; }
        }
        const mid = cnt ? sum / cnt : 0;
        const pre = Number(impClamp(mid, IMPORT_PREAMP_MIN_DB, IMPORT_PREAMP_MAX_DB).toFixed(1));
        const shape = Float64Array.from(total, (v) => v - pre);

        const bands = fitParametricEq(shape, sr, EQ_MAX_BANDS);

        // Report how close the fit is, over the range the solver can actually reach.
        const fit = new Float64Array(LOG_FREQS.length);
        bands.forEach((b) => {
          const c = computeBandMagnitudeDb(b, LOG_FREQS, sr);
          for (let i = 0; i < fit.length; i++) fit[i] += c[i];
        });
        const maxF = Math.min(MAX_FREQ, sr * 0.49);
        let se = 0, n = 0, worst = 0;
        for (let i = 0; i < LOG_FREQS.length; i++) {
          if (LOG_FREQS[i] > maxF) continue;
          const e = shape[i] - fit[i];
          se += e * e; n++;
          if (Math.abs(e) > worst) worst = Math.abs(e);
        }
        const rms = n ? Math.sqrt(se / n) : 0;
        const out = {
          format: res.format, label: res.label, bands: bands.map((b) => ({ ...b, rationale: `Fitted from ${res.label}` })),
          preampDb: pre, warnings: res.warnings.slice(), meta: res.meta
        };
        out.warnings.push(`Approximate: fitted ${bands.length} band${bands.length === 1 ? '' : 's'} to the imported response (RMS error ${rms.toFixed(2)} dB, worst ${worst.toFixed(1)} dB). The original filter types and Q values can't be recovered.`);
        if (Math.abs(mid - pre) > 0.05) out.warnings.push(`The response sits ${impFmt(mid)} dB off 0 dB in the midrange, more than the preamp can take, so the fit absorbs the rest.`);
        return out;
      }

      // ---------------------------------------------------------------- apply to the app
      function importPresetFromBuffer(buf) {
        let res = parsePresetBuffer(buf, LOG_FREQS);
        if (res.curve) res = fitCurveResultToBands(res);
        return res;
      }

      function applyImportedPreset(res) {
        if (!res.bands.length) return false;
        const stamp = Date.now();
        pushEqHistory();
        state.bands = res.bands.map((b, i) => ({ ...b, id: `imp_${i + 1}_${stamp}` }));
        state.selectedBandId = state.bands[0].id;
        if (Number.isFinite(res.preampDb)) {
          state.autoPreamp = false;
          state.preampDb = res.preampDb;
          const slider = document.getElementById('preampSlider');
          const readout = document.getElementById('preampReadout');
          const autoBtn = document.getElementById('btnAutoPreamp');
          if (slider) slider.value = state.preampDb;
          if (readout) readout.textContent = `${state.preampDb > 0 ? '+' : ''}${state.preampDb.toFixed(1)} dB`;
          if (autoBtn) autoBtn.className = AUTO_PREAMP_OFF_CLASS;
        }
        syncWebAudioBiquadNodes();
        renderBandsTable();
        return true;
      }

      // Shows what was imported and every note about it. Text comes from the file, so it is escaped.
      function renderImportReport(res, sourceName) {
        const box = document.getElementById('importReport');
        if (!box) return;
        const head = res.bands.length
          ? `Imported ${res.bands.length} band${res.bands.length === 1 ? '' : 's'} from ${res.label}${sourceName ? ` (${sourceName})` : ''}`
            + (Number.isFinite(res.preampDb) ? `, preamp ${res.preampDb.toFixed(1)} dB` : '')
          : `Nothing imported from ${sourceName || res.label}`;
        const items = res.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('');
        box.innerHTML = `
          <div class="flex items-start justify-between gap-2">
            <span class="text-xs font-bold text-[#1E1D1A]">${escapeHtml(head)}</span>
            <button type="button" id="btnDismissImportReport" class="text-xs text-[#5C5852] hover:text-[#1E1D1A] cursor-pointer" aria-label="Dismiss">✕</button>
          </div>
          ${items ? `<ul class="list-disc pl-5 mt-1 space-y-0.5 text-xs text-[#5C5852]">${items}</ul>` : ''}`;
        box.classList.remove('hidden');
        document.getElementById('btnDismissImportReport').addEventListener('click', () => box.classList.add('hidden'));
      }

      function reportImportFailure(message, sourceName) {
        const box = document.getElementById('importReport');
        showToast(message);
        if (!box) return;
        box.innerHTML = `
          <div class="flex items-start justify-between gap-2">
            <span class="text-xs font-bold text-[#C84B31]">Could not import${sourceName ? ` ${escapeHtml(sourceName)}` : ''}</span>
            <button type="button" id="btnDismissImportReport" class="text-xs text-[#5C5852] hover:text-[#1E1D1A] cursor-pointer" aria-label="Dismiss">✕</button>
          </div>
          <p class="mt-1 text-xs text-[#5C5852]">${escapeHtml(message)}</p>`;
        box.classList.remove('hidden');
        document.getElementById('btnDismissImportReport').addEventListener('click', () => box.classList.add('hidden'));
      }

      // Returns true when bands were loaded. `source` is the file name (or "pasted text").
      function importPresetBuffer(buf, source) {
        let res;
        try {
          res = importPresetFromBuffer(buf);
        } catch (err) {
          reportImportFailure(err && err.message ? err.message : 'Import failed.', source);
          return false;
        }
        if (!applyImportedPreset(res)) {
          renderImportReport(res, source);
          showToast('No usable filters found in that file');
          return false;
        }
        renderImportReport(res, source);
        const notes = res.warnings.length;
        showToast(`Imported ${res.bands.length} band${res.bands.length === 1 ? '' : 's'} from ${res.label}${notes ? ` (${notes} note${notes > 1 ? 's' : ''}, see below the export buttons)` : ''}`);
        return true;
      }

      function importPresetText(text, source) {
        return importPresetBuffer(new TextEncoder().encode(text).buffer, source);
      }

      // Import row, built next to the export buttons like the advanced export panel, so no HTML change.
      function injectImportUi() {
        if (document.getElementById('presetImportPanel')) return;
        const modal = document.getElementById('modalApo');
        const textarea = document.getElementById('apoImportTextarea');
        const host = textarea?.parentElement;
        if (!modal || !host) return;
        const topButton = document.getElementById('btnOpenApoModal');
        const topLabel = topButton?.querySelector('span');
        if (topLabel) topLabel.textContent = 'Import Preset';
        if (topButton) topButton.title = 'Import a preset file or paste a configuration';
        const heading = modal.querySelector('h3');
        if (heading) heading.textContent = 'Import Preset';
        const description = heading?.parentElement.querySelector('p');
        if (description) description.textContent = 'Open a preset file or paste a configuration below. The format is detected automatically.';
        const pasteLabel = host.querySelector('label');
        if (pasteLabel) { pasteLabel.textContent = 'Paste preset configuration'; pasteLabel.htmlFor = 'apoImportTextarea'; }
        textarea.placeholder = 'Paste Equalizer APO, GraphicEQ, DSP JSON, Poweramp, Easy Effects or CamillaDSP configuration…';
        modal.firstElementChild.style.maxHeight = '90vh';
        modal.firstElementChild.style.overflowY = 'auto';

        const btn = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#EFEAE1] hover:bg-[#DED8CC] text-[#1E1D1A] border border-[#DED8CC] transition cursor-pointer';
        const panel = document.createElement('div');
        panel.id = 'presetImportPanel';
        panel.className = 'w-full mt-3 pt-3 border-t border-[#DED8CC] flex flex-wrap items-center gap-2';
        panel.innerHTML = `
          <span class="text-xs font-bold text-[#5C5852] mr-1">Import preset</span>
          <button type="button" id="btnImportPresetFile" class="${btn}" title="Open a SonaDSP DSP JSON, Equalizer APO, Poweramp, Easy Effects, CamillaDSP, Wavelet GraphicEQ or convolution WAV file. The format is detected automatically.">Open file…</button>
          <span class="text-xs text-[#5C5852]">DSP JSON, Equalizer APO, Poweramp, Easy Effects, CamillaDSP, GraphicEQ, convolution .wav</span>
          <input type="file" id="presetImportInput" class="hidden" accept=".json,.txt,.yml,.yaml,.conf,.wav" />
          <div id="importReport" class="hidden w-full rounded-lg bg-[#F4F0EA] border border-[#DED8CC] p-2.5"></div>
        `;
        host.insertAdjacentElement('beforebegin', panel);

        const input = document.getElementById('presetImportInput');
        document.getElementById('btnImportPresetFile').addEventListener('click', () => input.click());
        input.addEventListener('change', async (e) => {
          const file = e.target.files && e.target.files[0];
          e.target.value = ''; // lets the same file be picked again
          if (!file) return;
          try {
            importPresetBuffer(await file.arrayBuffer(), file.name);
          } catch (err) {
            reportImportFailure('Could not read that file.', file.name);
          }
        });
      }

      // ====================================================================
      // 14. LOCALSTORAGE PERSISTENCE, NAMED PRESETS & URL HASH SHARING
      // ====================================================================
      const STORAGE_SESSION_KEY = 'sonadsp_session_v1';
      const STORAGE_PRESETS_KEY = 'sonadsp_presets_v1';
      let saveSessionTimer = null;
      let suppressAutoSave = false;

      const SHORT_TO_FILTER = {
        PK: 'peaking',
        LSQ: 'lowshelf',
        HSQ: 'highshelf',
        LP: 'lowpass',
        HP: 'highpass'
      };

      const FILTER_TO_SHORT = {
        peaking: 'PK',
        lowshelf: 'LSQ',
        highshelf: 'HSQ',
        lowpass: 'LP',
        highpass: 'HP'
      };

      // UTF-8 safe Base64URL encoder/decoder (forum-safe: only A-Z, a-z, 0-9, -, _)
      function encodeBase64Url(str) {
        const bytes = new TextEncoder().encode(str);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      }

      function decodeBase64Url(b64url) {
        const cleaned = b64url.trim().replace(/-/g, '+').replace(/_/g, '/');
        const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
        const bin = atob(cleaned + pad);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder().decode(bytes);
      }

      // ---- Compact URL Hash Serializer / Deserializer ----
      function packStateToHashPayload() {
        const payload = {
          v: 1,
          i: state.selectedIemKey,
          t: state.targetCurveKey,
          tl: Number(state.targetTiltDbPerOct.toFixed(2)),
          bs: Number(state.targetBassShelfDb.toFixed(2)),
          nf: state.normFreqHz,
          pa: Number(state.preampDb.toFixed(1)),
          ap: state.autoPreamp ? 1 : 0,
          eq: state.isEqActive ? 1 : 0,
          b: state.bands.map((b) => [
            b.enabled ? 1 : 0,
            FILTER_TO_SHORT[b.filterType] || 'PK',
            Math.round(b.frequency),
            Number(b.gain.toFixed(1)),
            Number(b.Q.toFixed(2)),
            b.rationale || ''
          ])
        };

        // Include AutoEq GitHub metadata so opening the link auto-fetches the FR curve
        if (state.selectedIemKey === 'custom' && state.activeAutoEqEntry) {
          const e = state.activeAutoEqEntry;
          payload.ae = [e.name, e.relPath, e.source, e.rig];
        } else if (state.selectedIemKey === 'custom' && state.activeSquigEntry && entryToShareTuple(state.activeSquigEntry)) {
          payload.sq = entryToShareTuple(state.activeSquigEntry);
        } else if (state.selectedIemKey === 'custom' && state.customIemName) {
          payload.cn = state.customIemName;
        }

        // A custom (IEM-as-target) curve is not in the link itself; carry where it came from instead.
        if (state.targetCurveKey === 'iem:custom' && state.targetCustomSource) {
          const s = state.targetCustomSource;
          if (s.k === 'ae') payload.ta = ['ae', s.entry.name, s.entry.relPath, s.entry.source, s.entry.rig];
          else if (s.k === 'sq' && entryToShareTuple(s.entry)) payload.ta = ['sq', ...entryToShareTuple(s.entry)];
        }

        return encodeBase64Url(JSON.stringify(payload));
      }

      function unpackHashPayloadToState(encodedStr, pushHistory = false) {
        try {
          const data = JSON.parse(decodeBase64Url(encodedStr));
          if (!data || typeof data !== 'object' || !Array.isArray(data.b)) return false;

          if (pushHistory && state.bands.length > 0) pushEqHistory();
          suppressAutoSave = true;

          // The target key comes from an untrusted link: accept known keys only.
          let restoreTargetFromSource = false;
          if (data.t === 'iem:custom') restoreTargetFromSource = true;
          else if (isValidTargetKey(data.t)) state.targetCurveKey = data.t;
          if (Number.isFinite(data.tl)) state.targetTiltDbPerOct = Math.max(-1.8, Math.min(1.0, Number(data.tl)));
          if (Number.isFinite(data.bs)) state.targetBassShelfDb = Math.max(0, Math.min(12, Number(data.bs)));
          if (data.nf === 500 || data.nf === 1000) state.normFreqHz = data.nf;
          if (Number.isFinite(data.pa)) state.preampDb = Math.max(-15, Math.min(12, Number(data.pa)));
          if (data.ap !== undefined) state.autoPreamp = Boolean(data.ap);
          if (data.eq !== undefined) state.isEqActive = Boolean(data.eq);

          state.bands = data.b.slice(0, EQ_MAX_BANDS).map((Tuple, idx) => {
            const [en, shortType, freq, gain, q, rationale] = Tuple;
            const filterType = SHORT_TO_FILTER[shortType] || 'peaking';
            const isPass = filterType === 'lowpass' || filterType === 'highpass';
            return {
              id: `sh_${idx + 1}_${Date.now()}`,
              enabled: Boolean(en),
              filterType,
              frequency: Math.round(Math.max(20, Math.min(20000, Number(freq) || 1000))),
              gain: isPass ? 0 : Number(Math.max(-BAND_GAIN_LIMIT_DB, Math.min(BAND_GAIN_LIMIT_DB, Number(gain) || 0)).toFixed(1)),
              Q: Number(clampQ(Number(q) || 1.0).toFixed(2)),
              rationale: typeof rationale === 'string' && rationale ? rationale : 'Shared preset band'
            };
          });
          state.selectedBandId = state.bands[0]?.id || 'b1';

          // Restore IEM selection or trigger AutoEq GitHub fetch
          if (data.i === 'custom' && Array.isArray(data.ae) && data.ae.length >= 2) {
            const entry = {
              name: data.ae[0],
              relPath: data.ae[1],
              source: data.ae[2] || 'AutoEq',
              rig: data.ae[3] || 'in-ear'
            };
            state.activeAutoEqEntry = entry;
            state.activeSquigEntry = null;
            state.customIemName = `${entry.name} (${entry.source})`;
            state.selectedIemKey = 'custom';
            // Fetch FR curve asynchronously without overwriting the unpacked bands
            loadModelFromAutoEqGitHub(entry, false, false);
          } else if (data.i === 'custom' && Array.isArray(data.sq) && entryFromShareTuple(data.sq)) {
            const entry = entryFromShareTuple(data.sq);
            state.activeSquigEntry = entry;
            state.activeAutoEqEntry = null;
            state.customIemName = `${entry.name} (${entry.source})`;
            state.selectedIemKey = 'custom';
            loadModelFromSquig(entry, 'fr');
          } else if (typeof data.i === 'string' && BUILTIN_IEM_PROFILES[data.i]) {
            state.selectedIemKey = data.i;
            state.activeAutoEqEntry = null; state.activeSquigEntry = null;
          }
          
          syncAllUiControlsFromState();
          suppressAutoSave = false;
          saveSessionNow();
          setSessionStatusBadge('Loaded from Share Link');
          if (restoreTargetFromSource) restoreSharedTarget(data.ta, data.tl, data.bs);
          return true;
        } catch (err) {
          suppressAutoSave = false;
          console.warn('SonaDSP: Could not parse URL share hash:', err);
          return false;
        }
      }

      function tryRestoreFromUrlHash(pushHistory = false) {
        const hash = window.location.hash.replace(/^#/, '');
        if (!hash) return false;
        const params = new URLSearchParams(hash);
        const packed = params.get('s') || (hash.startsWith('s=') ? hash.slice(2) : null);
        if (!packed) return false;
        return unpackHashPayloadToState(packed, pushHistory);
      }

      async function copyShareLinkToClipboard() {
        const code = packStateToHashPayload();
        const newHash = `#s=${code}`;
        if (window.history && window.history.replaceState) {
          window.history.replaceState(null, '', newHash);
        } else {
          window.location.hash = newHash;
        }
        const shareUrl = window.location.href;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(shareUrl);
          } else {
            copyTextToClipboard(shareUrl);
          }
        } catch (_) {
          copyTextToClipboard(shareUrl);
        }
        setSessionStatusBadge('Share Link Active');
        const targetNotShared = state.targetCurveKey === 'iem:custom' && !(state.targetCustomSource && (state.targetCustomSource.k === 'ae' || entryToShareTuple(state.targetCustomSource.entry)));
        showToast(targetNotShared
          ? 'Link copied, but your custom target came from a local file and is not included. The recipient will get the default target.'
          : 'Copied shareable preset link to clipboard!');
      }

      // ---- LocalStorage Session Persistence ----
      function serializeCurveArray(floatArr) {
        if (!floatArr || !floatArr.length) return null;
        const out = new Array(floatArr.length);
        for (let i = 0; i < floatArr.length; i++) {
          out[i] = Number(floatArr[i].toFixed(2));
        }
        return out;
      }

      function buildSessionSnapshot() {
        return {
          v: 1,
          ts: Date.now(),
          selectedIemKey: state.selectedIemKey,
          customIemName: state.customIemName,
          customIemCurve: state.selectedIemKey === 'custom' ? serializeCurveArray(state.customIemCurve) : null,
          activeAutoEqEntry: state.activeAutoEqEntry,
          activeSquigEntry: state.activeSquigEntry,
          targetCustomSource: state.targetCustomSource,
          targetCurveKey: state.targetCurveKey,
          targetCustomName: state.targetCustomName,
          targetCustomCurve: state.targetCurveKey === 'iem:custom' ? serializeCurveArray(state.targetCustomCurve) : null,
          targetTiltDbPerOct: state.targetTiltDbPerOct,
          solver: { ...state.solver },
          targetBassShelfDb: state.targetBassShelfDb,
          normFreqHz: state.normFreqHz,
          isEqActive: state.isEqActive,
          preampDb: state.preampDb,
          autoPreamp: state.autoPreamp,
          selectedBandId: state.selectedBandId,
          showLiveFft: state.showLiveFft,
          fftGainOffsetDb: state.fftGainOffsetDb,
          bands: state.bands,
          aiPrompt: document.getElementById('aiPromptInput')?.value || '',
          apiEndpoint: state.apiEndpoint,
          modelId: state.modelId,
          useFallback: state.useFallback
        };
      }

      function saveSessionNow() {
        if (suppressAutoSave) return;
        try {
          localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(buildSessionSnapshot()));
          setSessionStatusBadge('Saved locally');
        } catch (err) {
          console.warn('SonaDSP: Failed to save session to localStorage:', err);
        }
      }

      function scheduleSaveSession() {
        if (suppressAutoSave) return;
        clearTimeout(saveSessionTimer);
        saveSessionTimer = setTimeout(saveSessionNow, 150);
      }

      function applySnapshotToState(snap, pushHistory = false) {
        if (!snap || typeof snap !== 'object') return false;
        if (pushHistory && state.bands.length > 0) pushEqHistory();

        suppressAutoSave = true;

        if (typeof snap.selectedIemKey === 'string') state.selectedIemKey = snap.selectedIemKey;
        if (typeof snap.customIemName === 'string') state.customIemName = snap.customIemName;
        if (Array.isArray(snap.customIemCurve) && snap.customIemCurve.length === NUM_FREQ_POINTS) {
          state.customIemCurve = new Float32Array(snap.customIemCurve);
        }
        state.activeAutoEqEntry = snap.activeAutoEqEntry || null;
        state.activeSquigEntry = (snap.activeSquigEntry && snap.activeSquigEntry.provider === 'squig' && typeof snap.activeSquigEntry.file === 'string') ? snap.activeSquigEntry : null;

        if (typeof snap.targetCurveKey === 'string' && (isValidTargetKey(snap.targetCurveKey) || snap.targetCurveKey === 'iem:custom')) state.targetCurveKey = snap.targetCurveKey;
        state.targetCustomSource = (snap.targetCustomSource && (snap.targetCustomSource.k === 'ae' || snap.targetCustomSource.k === 'sq') && snap.targetCustomSource.entry) ? snap.targetCustomSource : null;
        if (typeof snap.targetCustomName === 'string') state.targetCustomName = snap.targetCustomName;
        if (Array.isArray(snap.targetCustomCurve) && snap.targetCustomCurve.length === NUM_FREQ_POINTS) {
          state.targetCustomCurve = new Float32Array(snap.targetCustomCurve);
        }

        if (state.targetCurveKey === 'iem:custom' && !state.targetCustomCurve) state.targetCurveKey = DEFAULT_TARGET_KEY; // curve missing from the snapshot

        state.solver = sanitizeSolverOptions(snap.solver);
        syncSolverControlsUi();

        if (Number.isFinite(snap.targetTiltDbPerOct)) state.targetTiltDbPerOct = snap.targetTiltDbPerOct;
        if (Number.isFinite(snap.targetBassShelfDb)) state.targetBassShelfDb = snap.targetBassShelfDb;
        if (snap.normFreqHz === 500 || snap.normFreqHz === 1000) state.normFreqHz = snap.normFreqHz;
        if ( typeof snap.isEqActive === 'boolean') state.isEqActive = snap.isEqActive;
        if (Number.isFinite(snap.preampDb)) state.preampDb = snap.preampDb;
        if (typeof snap.autoPreamp === 'boolean') state.autoPreamp = snap.autoPreamp;
        if (typeof snap.showLiveFft === 'boolean') state.showLiveFft = snap.showLiveFft;
        if (Number.isFinite(snap.fftGainOffsetDb)) state.fftGainOffsetDb = snap.fftGainOffsetDb;

        if (Array.isArray(snap.bands) && snap.bands.length > 0) {
          state.bands = snap.bands.slice(0, EQ_MAX_BANDS).map((b, i) => ({
            id: b.id || `b_${i + 1}_${Date.now()}`,
            enabled: b.enabled !== false,
            filterType: FILTER_TYPES.some((t) => t.value === b.filterType) ? b.filterType : 'peaking',
            frequency: Math.round(Math.max(20, Math.min(20000, Number(b.frequency) || 1000))),
            gain: Number(Math.max(-BAND_GAIN_LIMIT_DB, Math.min(BAND_GAIN_LIMIT_DB, Number(b.gain) || 0)).toFixed(1)),
            Q: Number(clampQ(Number(b.Q) || 1.0).toFixed(2)),
            rationale: b.rationale || ''
          }));
          state.selectedBandId = snap.selectedBandId && state.bands.some((b) => b.id === snap.selectedBandId)
            ? snap.selectedBandId
            : state.bands[0].id;
        }

        if (typeof snap.aiPrompt === 'string') {
          const promptEl = document.getElementById('aiPromptInput');
          if (promptEl) promptEl.value = snap.aiPrompt;
        }
        if (typeof snap.apiEndpoint === 'string' && snap.apiEndpoint) state.apiEndpoint = snap.apiEndpoint;
        if (typeof snap.modelId === 'string' && snap.modelId) state.modelId = snap.modelId;
        if (typeof snap.useFallback === 'boolean') state.useFallback = snap.useFallback;

        suppressAutoSave = false;
        syncAllUiControlsFromState();

        // If custom AutoEq entry was saved without cached curve array, fetch it from GitHub
        if (state.selectedIemKey === 'custom' && !state.customIemCurve && state.activeAutoEqEntry) {
          loadModelFromAutoEqGitHub(state.activeAutoEqEntry, false, false);
        }
        return true;
      }

      function tryRestoreSessionFromLocalStorage() {
        try {
          const raw = localStorage.getItem(STORAGE_SESSION_KEY);
          if (!raw) return false;
          const snap = JSON.parse(raw);
          const ok = applySnapshotToState(snap, false);
          if (ok) setSessionStatusBadge('Restored session');
          return ok;
        } catch (err) {
          console.warn('SonaDSP: Could not restore session from localStorage:', err);
          return false;
        }
      }

      // Synchronizes all DOM dropdowns, sliders, and badges after state is loaded
      function syncAllUiControlsFromState() {
        // 1. IEM Select & Title Badge
        const iemSel = document.getElementById('iemSelect');
        if (iemSel) {
          if (state.selectedIemKey === 'custom') {
            let customOpt = iemSel.querySelector('option[value="custom"]');
            if (!customOpt) {
              customOpt = document.createElement('option');
              customOpt.value = 'custom';
              iemSel.prepend(customOpt);
            }
            const prefix = state.activeAutoEqEntry ? 'AutoEq' : (state.activeSquigEntry ? 'Squig' : 'Imported');
            customOpt.textContent = `${prefix}: ${state.customIemName || 'Custom IEM'}`;
            iemSel.value = 'custom';
            document.getElementById('activeIemTitleBadge').textContent = state.customIemName || 'Custom IEM';
            document.getElementById('btnLoadOfficialAutoEqPeq')?.classList.toggle('hidden', !state.activeAutoEqEntry);
          } else {
            if (BUILTIN_IEM_PROFILES[state.selectedIemKey]) {
              iemSel.value = state.selectedIemKey;
            } else {
              state.selectedIemKey = 'simgot_em6l';
              iemSel.value = 'simgot_em6l';
            }
            const optText = iemSel.options[iemSel.selectedIndex]?.text || BUILTIN_IEM_PROFILES[state.selectedIemKey].name;
            document.getElementById('activeIemTitleBadge').textContent = optText;
            document.getElementById('btnLoadOfficialAutoEqPeq')?.classList.add('hidden');
          }
        }

        // 2. Target Select & Modifiers
        const targetSel = document.getElementById('targetSelect');
        if (targetSel) {
          if (state.targetCurveKey === 'iem:custom' && state.targetCustomCurve) {
            let opt = targetSel.querySelector('option[value="iem:custom"]');
            if (!opt) {
              opt = document.createElement('option');
              opt.value = 'iem:custom';
              targetSel.prepend(opt);
            }
            opt.textContent = `Target: ${state.targetCustomName || 'Custom'}`;
          }
          targetSel.value = state.targetCurveKey;
        }
        syncTargetSlidersUi();

        // 3. Normalization Frequency Pills
        document.getElementById('btnNorm500').className = state.normFreqHz === 500 ? NORM_ACTIVE_CLASS : NORM_INACTIVE_CLASS;
        document.getElementById('btnNorm1000').className = state.normFreqHz === 1000 ? NORM_ACTIVE_CLASS : NORM_INACTIVE_CLASS;

        // 4. Preamp & Auto-Preamp
        const preampSlider = document.getElementById('preampSlider');
        const preampReadout = document.getElementById('preampReadout');
        const btnAutoPre = document.getElementById('btnAutoPreamp');
        if (preampSlider) preampSlider.value = state.preampDb;
        if (preampReadout) preampReadout.textContent = `${state.preampDb > 0 ? '+' : ''}${state.preampDb.toFixed(1)} dB`;
        if (btnAutoPre) btnAutoPre.className = state.autoPreamp ? AUTO_PREAMP_ON_CLASS : AUTO_PREAMP_OFF_CLASS;

        // 5. A/B Bypass & Live FFT
        updateAbButtonUi();
        const chkFft = document.getElementById('chkShowFft');
        const fftSlider = document.getElementById('fftGainSlider');
        const fftReadout = document.getElementById('fftGainReadout');
        if (chkFft) chkFft.checked = state.showLiveFft;
        if (fftSlider) fftSlider.value = state.fftGainOffsetDb;
        if (fftReadout) fftReadout.textContent = `+${state.fftGainOffsetDb}dB`;

        // 6. AI Config Modal Fields
        const cfgEnd = document.getElementById('cfgEndpoint');
        const cfgMod = document.getElementById('cfgModel');
        const cfgFall = document.getElementById('cfgFallback');
        if (cfgEnd) cfgEnd.value = state.apiEndpoint;
        if (cfgMod) cfgMod.value = state.modelId;
        if (cfgFall) cfgFall.checked = state.useFallback;

        // 7. Recompute curves, sync DSP nodes & re-render table
        syncWebAudioBiquadNodes();
        renderBandsTable();
      }

      // ---- Named User Presets in LocalStorage ----
      function loadUserPresetsMap() {
        try {
          const raw = localStorage.getItem(STORAGE_PRESETS_KEY);
          return raw ? JSON.parse(raw) : {};
        } catch (_) {
          return {};
        }
      }

      function saveUserPresetsMap(map) {
        try {
          localStorage.setItem(STORAGE_PRESETS_KEY, JSON.stringify(map));
        } catch (err) {
          showToast('Storage quota exceeded while saving preset');
        }
      }

      function defaultSuggestedPresetName() {
        const iemName = state.selectedIemKey === 'custom'
          ? (state.customIemName || 'Custom IEM')
          : (BUILTIN_IEM_PROFILES[state.selectedIemKey]?.name.replace(/\s*\(approx\.\)\s*$/i, '') || 'IEM');
        return `${iemName} — ${getTargetLabel()}`;
      }

      function renderPresetDropdownUi(selectedName = '') {
        const sel = document.getElementById('userPresetSelect');
        const delBtn = document.getElementById('btnDeleteUserPreset');
        if (!sel) return;

        const map = loadUserPresetsMap();
        const names = Object.keys(map).sort((a, b) => (map[b].ts || 0) - (map[a].ts || 0));

        sel.innerHTML = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = names.length > 0 ? `Saved Presets (${names.length})...` : 'No saved presets yet';
        sel.appendChild(placeholder);

        names.forEach((name) => {
          const opt = document.createElement('option');
          opt.value = name;
          opt.textContent = name;
          if (name === selectedName) opt.selected = true;
          sel.appendChild(opt);
        });

        if (delBtn) {
          delBtn.disabled = !sel.value;
          delBtn.classList.toggle('opacity-40', !sel.value);
        }
      }

      function setSessionStatusBadge(text) {
        const badge = document.getElementById('sessionStatusBadge');
        if (badge) badge.textContent = text;
      }

      function injectPresetsAndShareUi() {
        if (document.getElementById('sonaPresetToolbar')) return;

        // 1. Add "Share Link" button to Top Studio Header (next to Export / Import APO)
        const apoBtn = document.getElementById('btnOpenApoModal');
        if (apoBtn && apoBtn.parentElement) {
          const shareHeaderBtn = document.createElement('button');
          shareHeaderBtn.id = 'btnCopyShareLinkHeader';
          shareHeaderBtn.type = 'button';
          shareHeaderBtn.title = 'Pack current EQ & IEM state into the URL hash and copy link';
          shareHeaderBtn.className = 'flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#FBF9F5] hover:bg-[#EFEAE1] text-[#1E1D1A] border border-[#DED8CC] text-sm font-semibold transition cursor-pointer';
          shareHeaderBtn.innerHTML = `
            <svg class="w-4 h-4 text-[#2E644C]" fill="none" stroke="currentColor" stroke-width="2.1" viewBox="0 0 24 24">
              <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <span>Copy Share Link</span>
          `;
          shareHeaderBtn.addEventListener('click', copyShareLinkToClipboard);
          apoBtn.insertAdjacentElement('beforebegin', shareHeaderBtn);
        }

        // 2. Inject Preset & Session Bar above the Parametric Equalizer Bands Table
        const bandsContainer = document.getElementById('bandsTableContainer');
        if (!bandsContainer) return;

        const bar = document.createElement('div');
        bar.id = 'sonaPresetToolbar';
        bar.className = 'studio-well p-3 flex flex-wrap items-center justify-between gap-2.5';
        bar.innerHTML = `
          <div class="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
            <span class="text-xs font-bold uppercase tracking-wider text-[#5C5852] mr-1">Presets:</span>
            <select id="userPresetSelect" class="bg-[#FBF9F5] border border-[#DED8CC] rounded-xl px-3 py-1.5 text-xs font-bold text-[#1E1D1A] focus:outline-none focus:border-[#C84B31] cursor-pointer max-w-[220px] truncate">
            </select>
            <input
              id="userPresetNameInput"
              type="text"
              placeholder="Preset name (optional)..."
              class="bg-[#FBF9F5] border border-[#DED8CC] rounded-xl px-3 py-1.5 text-xs font-semibold text-[#1E1D1A] placeholder-[#857F75] focus:outline-none focus:border-[#C84B31] w-44 sm:w-52"
            />
            <button id="btnSaveUserPreset" type="button" class="px-3 py-1.5 rounded-xl bg-[#2E644C] hover:bg-[#214B38] text-[#FBF9F5] text-xs font-bold transition cursor-pointer">
              Save Preset
            </button>
            <button id="btnDeleteUserPreset" type="button" disabled class="px-2.5 py-1.5 rounded-xl bg-[#FBF9F5] hover:bg-[#EFEAE1] text-[#5C5852] hover:text-[#C84B31] border border-[#DED8CC] text-xs font-bold transition cursor-pointer opacity-40" title="Delete selected preset">
              Delete
            </button>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <span id="sessionStatusBadge" class="font-mono-num text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-[#FBF9F5] text-[#5C5852] border border-[#DED8CC]">
              Auto-Save Ready
            </span>
            <button id="btnCopyShareLinkBar" type="button" class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#C84B31] hover:bg-[#AD3B23] text-[#FBF9F5] text-xs font-bold transition cursor-pointer shadow-2xs">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24">
                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span>Copy Share Link</span>
            </button>
          </div>
        `;

        bandsContainer.insertAdjacentElement('beforebegin', bar);
        renderPresetDropdownUi();

        // Event Listeners for Preset Bar
        const presetSel = document.getElementById('userPresetSelect');
        const nameInput = document.getElementById('userPresetNameInput');

        presetSel.addEventListener('change', () => {
          const name = presetSel.value;
          document.getElementById('btnDeleteUserPreset').disabled = !name;
          document.getElementById('btnDeleteUserPreset').classList.toggle('opacity-40', !name);
          if (!name) return;

          const map = loadUserPresetsMap();
          const preset = map[name];
          if (preset && applySnapshotToState(preset, true)) {
            nameInput.value = name;
            saveSessionNow();
            showToast(`Loaded preset: ${name}`);
          }
        });

        document.getElementById('btnSaveUserPreset').addEventListener('click', () => {
          const rawName = nameInput.value.trim() || defaultSuggestedPresetName();
          const map = loadUserPresetsMap();
          map[rawName] = buildSessionSnapshot();
          saveUserPresetsMap(map);
          nameInput.value = rawName;
          renderPresetDropdownUi(rawName);
          showToast(`Saved preset "${rawName}"`);
        });

        nameInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            document.getElementById('btnSaveUserPreset').click();
          }
        });

        document.getElementById('btnDeleteUserPreset').addEventListener('click', () => {
          const name = presetSel.value;
          if (!name) return;
          const map = loadUserPresetsMap();
          delete map[name];
          saveUserPresetsMap(map);
          if (nameInput.value.trim() === name) nameInput.value = '';
          renderPresetDropdownUi('');
          showToast(`Deleted preset "${name}"`);
        });

        document.getElementById('btnCopyShareLinkBar').addEventListener('click', copyShareLinkToClipboard);

        // Save when AI prompt or FFT controls change
        document.getElementById('aiPromptInput')?.addEventListener('input', scheduleSaveSession);
        document.getElementById('chkShowFft')?.addEventListener('change', scheduleSaveSession);
        document.getElementById('fftGainSlider')?.addEventListener('input', scheduleSaveSession);
        document.getElementById('btnSaveAiConfig')?.addEventListener('click', scheduleSaveSession);

        // Flush pending debounced save on tab close / refresh
        window.addEventListener('beforeunload', () => {
          if (saveSessionTimer) {
            clearTimeout(saveSessionTimer);
            saveSessionNow();
          }
        });

        // Live-update if the user pastes a new #s=... share link into the URL bar
        window.addEventListener('hashchange', () => {
          if (tryRestoreFromUrlHash(true)) {
            showToast('Loaded preset from URL hash');
          }
        });
      }
      
      // Material You Sun & Moon Theme Switch
      function initMaterialThemeSwitch() {
        const btn = document.getElementById('themeToggleBtn');
        if (!btn) return;
        const syncAria = () => {
          const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
          btn.setAttribute('aria-checked', String(isDark));
        };
        syncAria();

        btn.addEventListener('click', () => {
          const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
          const next = current === 'dark' ? 'light' : 'dark';
          document.documentElement.setAttribute('data-theme', next);
          try { localStorage.setItem('sonadsp_theme', next); } catch (_) {}
          syncAria();
          showToast(next === 'dark' ? 'Dark theme enabled' : 'Light theme enabled');
        });
      }
      initMaterialThemeSwitch();

      // Initial Boot
      window.addEventListener('load', () => {
        injectAdvancedExportUi();
        injectImportUi();
        injectPresetsAndShareUi();
        labelApproximateIemProfiles();
        populateIemTargetOptions();
        populateRealTargetOptions();
        injectSquigUi();
        injectSolverControls();
        injectApiKeyRemember();

        // Priority 1: Shared URL hash (#s=...) | Priority 2: Previous localStorage session
        const loadedFromHash = tryRestoreFromUrlHash(false);
        if (!loadedFromHash) {
          tryRestoreSessionFromLocalStorage();
        }

        recomputeAcousticCurves();
        renderBandsTable();
        renderTelemetryMatrix();
        updateApoPreviewUi();
        updateActiveBandPillUi();
        fetchFullAutoEqMasterIndex();
        setupRenderScheduling();
        requestAnimationFrame(renderCanvasLoop);
      });