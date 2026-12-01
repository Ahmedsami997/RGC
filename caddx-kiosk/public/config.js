// CaddX kiosk settings. Edit this file to customise the screen (no rebuild needed).
window.CADDX_CONFIG = {
  // Where the chat API lives. "" = same server that serves this page.
  apiBase: "",
  // Must match CADDX_KIOSK_KEY on the server if you set one (optional).
  kioskKey: "",

  // Starting language: "en" or "ar". Guests can switch by tapping the language in the header.
  defaultLang: "en",

  // Spoken greeting when a guest walks up (camera) or taps the mic.
  greeting: {
    en: "Hi! I'm CaddX. How can I help you?",
    ar: "أهلاً! أنا كادكس. كيف أقدر أساعدك؟",
  },
  // Text shown while nobody is in front of the screen.
  attractText: {
    en: "Just say “Hi CaddX” — or tap the mic to talk to me",
    ar: "قل «هاي كادكس» — أو اضغط على الميكروفون للتحدث معي",
  },
  // While nobody is there: every `everyMs` CaddX does a short silent "talking" moment
  // and shows one of these invitations (no sound - he doesn't talk to an empty room).
  attract: {
    enabled: true,
    everyMs: 30000,
    talkMs: 5000,
    lines: {
      en: [
        "Hi there! Ask me about tee times, lessons or dining at the club.",
        "Planning a round? Say “Hi CaddX” and I'll help you book.",
        "Want to improve your swing? Ask me for a quick golf tip!",
        "Hungry? I can tell you what's open at Links, Slice or Café T.",
      ],
      ar: [
        "أهلاً! اسألني عن مواعيد اللعب أو الدروس أو المطاعم في النادي.",
        "تخطط لجولة غولف؟ قل «هاي كادكس» وسأساعدك في الحجز.",
        "تريد تحسين ضربتك؟ اسألني عن نصيحة سريعة في الغولف!",
        "جائع؟ أخبرك بما هو مفتوح في لينكس أو سلايس أو كافيه تي.",
      ],
    },
  },

  // Quick question chips (tap to ask).
  suggestions: {
    en: [
      "How do I book a tee time?",
      "Where can I eat at the club?",
      "Do you offer golf lessons?",
      "Can I play golf at night?",
      "How can I fix my slice?",
    ],
    ar: [
      "كيف أحجز وقتاً للعب؟",
      "أين يمكنني تناول الطعام في النادي؟",
      "هل تقدمون دروس غولف؟",
      "هل يمكنني اللعب ليلاً؟",
      "كيف أصلح ضربة السلايس؟",
    ],
  },

  // Wake word: say "Hi CaddX" (or "Hey CaddX ...your question") to start talking - no tapping.
  // helloWhenSeen: a simple "Hello"/"مرحبا" also works when the camera sees someone in front.
  wake: {
    enabled: true,
    lang: "en",
    helloWhenSeen: true,
  },

  // Cloud voice (ElevenLabs): used automatically when ELEVENLABS_API_KEY is set on the server.
  // Set to false to always use the screen's own voice.
  cloudVoice: false, // off: CaddX uses the free offline voice (app v6 + SherpaTTS)

  // Graphics: "auto" = light effects on Android screens (smooth on big 4K panels), full on PCs.
  // "lite" = always light, "full" = always all effects. You can also add ?perf=lite to the URL.
  performance: "auto",

  // Camera presence detection
  camera: {
    enabled: true,
    showPreview: true, // small round camera preview at the top
    autoGreet: true, // start talking automatically when a face is detected
    minFaceWidth: 0.07, // face must be at least 7% of the frame width (person within ~2-3 m)
    arriveMs: 800, // face must be seen this long before greeting
    leaveMs: 20000, // nobody seen this long => conversation ends and resets
  },

  // Voice
  voice: {
    // Exact voice names to prefer (first match wins). Leave empty for automatic choice.
    // Best on Windows Edge: "Microsoft Andrew Online (Natural)", "Microsoft Ali Online (Natural) - Arabic (Bahrain)"
    en: [],
    ar: [],
    rate: 1.0,
    pitch: 1.0,
    // Interrupt by talking: false = CaddX always finishes what he is saying, whatever he hears
    // (staff/guests can still tap the mic to stop him). true = talking over him stops him.
    bargeIn: false,
    // Only accept speech while the camera sees someone in front of the screen (stops CaddX
    // "hearing" background noise). Speech is also accepted for 20 s after anyone touches the screen.
    requireFace: true,
    // If bargeIn is true: how much louder (dB) than the background a voice must be to interrupt.
    bargeInDb: 14,
  },

  // HeyGen LiveAvatar: real presenter video with exact lip-sync.
  // Turned on automatically when LIVEAVATAR_API_KEY is set on the server.
  liveAvatar: {
    enabled: false, // turned off: CaddX uses the photo presenter + ElevenLabs voice
    connectTimeoutMs: 15000, // if the live avatar is not ready by then, use the photo avatar
    speakTimeoutMs: 9000, // if it does not start talking by then, use the backup voice
    bargeIn: true, // guest can interrupt by talking
    idleEndMs: 120000, // end a silent live conversation after 2 minutes (saves credits)
  },

  // Optional avatar videos (put files in public/assets/). If missing, the photo is animated instead.
  avatarVideos: {
    idle: "assets/avatar-idle.mp4",
    talking: "assets/avatar-talking.mp4",
    // Smaller versions used on Android kiosk screens (light mode) for smooth playback.
    idleLite: "assets/avatar-idle-720.mp4",
    talkingLite: "assets/avatar-talking-720.mp4",
  },

  // Restart the page every night at this hour (local time) to keep the kiosk fresh. null = off.
  nightlyReloadHour: 4,
};
