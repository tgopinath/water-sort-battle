// Lightweight i18n. English is the source; missing keys fall back to English.
const S = {
  en: { journey: 'Journey', map: 'Level Map', continue: 'Continue', hint: 'Hint', play: 'Play', ranks: 'Ranks', friends: 'Friends', profile: 'Profile', quick: 'Quick Match', quickSub: 'Race a stranger online',
    withFriends: 'Play With Friends', withFriendsSub: 'Create a private room', join: 'Join Room', joinSub: 'Enter a 6-letter code',
    practice: 'Practice', practiceSub: 'Solo, no clock pressure', bots: 'vs AI Bot', botsSub: 'Labeled AI opponents', daily: 'Daily Challenge',
    dailySub: 'Same puzzle for everyone', endless: 'Endless', endlessSub: 'Climb until you stop', tour: 'Tournament', tourSub: '4 players, knockout',
    settings: 'Settings', undo: 'Undo', restart: 'Restart', forfeit: 'Leave', you: 'You', opponent: 'Opponent', moves: 'Moves', bottles: 'Bottles',
    victory: 'Victory!', defeat: 'Defeat', draw: 'Draw', playAgain: 'Play Again', rematch: 'Rematch', lobby: 'Back to Lobby', cancel: 'Cancel',
    searching: 'Finding an opponent…', difficulty: 'Difficulty', mode: 'Mode', start: 'Start Match', ready: "I'm Ready", notReady: 'Not ready',
    leave: 'Leave', copy: 'Copy', share: 'Share Invite', waitingGuest: 'Waiting for a friend to join…' },
  es: { journey: 'Viaje', map: 'Mapa', continue: 'Continuar', hint: 'Pista', play: 'Jugar', ranks: 'Ranking', friends: 'Amigos', profile: 'Perfil', quick: 'Partida rápida', quickSub: 'Compite con un desconocido',
    withFriends: 'Jugar con amigos', withFriendsSub: 'Crea una sala privada', join: 'Unirse', joinSub: 'Código de 6 letras', practice: 'Práctica',
    practiceSub: 'Solo, sin presión', bots: 'contra IA', botsSub: 'Rivales IA identificados', daily: 'Reto diario', dailySub: 'El mismo puzle para todos',
    endless: 'Sin fin', endlessSub: 'Sube hasta parar', tour: 'Torneo', tourSub: '4 jugadores, eliminatoria', settings: 'Ajustes', undo: 'Deshacer',
    restart: 'Reiniciar', forfeit: 'Salir', you: 'Tú', opponent: 'Rival', moves: 'Movs', bottles: 'Botellas', victory: '¡Victoria!', defeat: 'Derrota',
    draw: 'Empate', playAgain: 'Otra vez', rematch: 'Revancha', lobby: 'Volver', cancel: 'Cancelar', searching: 'Buscando rival…', difficulty: 'Dificultad',
    mode: 'Modo', start: 'Empezar', ready: 'Listo', notReady: 'No listo', leave: 'Salir', copy: 'Copiar', share: 'Invitar', waitingGuest: 'Esperando a tu amigo…' },
  hi: { journey: 'सफ़र', map: 'लेवल मैप', continue: 'जारी रखें', hint: 'संकेत', restart: 'फिर से', forfeit: 'छोड़ें', play: 'खेलें', ranks: 'रैंक', friends: 'दोस्त', profile: 'प्रोफ़ाइल', quick: 'क्विक मैच', withFriends: 'दोस्तों के साथ', join: 'रूम जॉइन करें',
    practice: 'अभ्यास', bots: 'AI बॉट से', daily: 'डेली चैलेंज', endless: 'एंडलेस', tour: 'टूर्नामेंट', settings: 'सेटिंग्स', undo: 'वापस',
    you: 'आप', opponent: 'विरोधी', moves: 'चालें', victory: 'जीत!', defeat: 'हार', draw: 'बराबरी', playAgain: 'फिर खेलें', rematch: 'रीमैच',
    lobby: 'लॉबी', cancel: 'रद्द करें', searching: 'विरोधी ढूँढ रहे हैं…', start: 'मैच शुरू', ready: 'मैं तैयार हूँ', leave: 'छोड़ें' },
  ta: { journey: 'பயணம்', map: 'நிலை வரைபடம்', continue: 'தொடர்', hint: 'குறிப்பு', restart: 'மீண்டும் தொடங்கு', forfeit: 'வெளியேறு', play: 'விளையாடு', ranks: 'தரவரிசை', friends: 'நண்பர்கள்', profile: 'சுயவிவரம்', quick: 'விரைவு போட்டி', withFriends: 'நண்பர்களுடன்',
    join: 'அறையில் சேர்', practice: 'பயிற்சி', bots: 'AI உடன்', daily: 'தினசரி சவால்', endless: 'முடிவில்லா', tour: 'போட்டித்தொடர்',
    settings: 'அமைப்புகள்', undo: 'செயல்தவிர்', you: 'நீங்கள்', opponent: 'எதிராளி', moves: 'நகர்வுகள்', victory: 'வெற்றி!', defeat: 'தோல்வி',
    draw: 'சமநிலை', playAgain: 'மீண்டும்', rematch: 'மறுபோட்டி', lobby: 'லாபி', cancel: 'ரத்து', searching: 'எதிராளியைத் தேடுகிறது…',
    start: 'தொடங்கு', ready: 'நான் தயார்', leave: 'வெளியேறு' },
};
export const LANGS = { en: 'English', es: 'Español', hi: 'हिन्दी', ta: 'தமிழ்' };
let lang = 'en';
export const setLang = (l) => { lang = S[l] ? l : 'en'; document.documentElement.lang = lang; };
export const t = (k) => (S[lang] && S[lang][k]) || S.en[k] || k;
