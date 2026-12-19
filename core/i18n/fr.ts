import type { Translation } from 'cortico/core/language.ts';
import type { CoreText } from './index.ts';

const MAC = process.platform === 'darwin';

const fr: Translation<CoreText> = {
  settings: {
    language: { title: 'Langue', description: "L'interface et Coo utilisent cette langue. Prend effet immédiatement." },
    proxyUrl: { title: 'Proxy réseau', description: 'Laissez vide pour suivre le proxy système (HTTP/HTTPS/SOCKS5), ou saisissez une adresse telle que socks5h://127.0.0.1:1080 ou http://127.0.0.1:7890.' },
    contextRing: { title: 'Anneau de contexte', description: 'Affiche dans la zone de saisie de la page Discussion un anneau indiquant combien il reste avant la mise en ordre de la conversation précédente.' },
    privacyMode: { title: 'Mode confidentialité', description: 'Suspend globalement la lecture des titres de fenêtres, captures d’écran et vidéo en boucle dans toutes les extensions.' },    quietHoursEnabled: { title: 'Enable quiet hours', description: 'When off, quiet hours do not suppress proactive speech or watches.' },

    quietStartHour: { title: 'Quiet hours start', description: 'Hour (0–23) when autonomous proactive messages and self-initiated watches pause.' },
    quietEndHour: { title: 'Quiet hours end', description: 'Hour (0–23) when autonomous outreach resumes; equal to start disables quiet hours.' },
    roundsSoft: { title: 'Rappel de conclusion', suffix: 'requêtes', description: "Après ce nombre de requêtes au modèle dans un même réveil, un rappel demande à Coo de conclure ce qui est en cours et de terminer le tour." },
    roundsHard: { title: 'Requêtes par réveil', suffix: 'requêtes', description: 'Le maximum de requêtes au modèle dans un même réveil ; le tour se termine quand il est atteint.' },
  },

  failure: {
    text: (n: number, status: number, reason: string, advice: string) => `Mes ${n} dernières requêtes au modèle ont échoué. Erreur${status ? ` ${status}` : ''} : ${reason}.${advice && ` ${advice}`}`,
    reasoningReplay: (n: number) => `Mes ${n} dernières requêtes au modèle ont échoué : ce service exige que la réflexion soit renvoyée avant chaque appel d'outil, et Coopanion a désactivé cela pour lui. Merci de le signaler aux développeurs : https://github.com/Pal-AI-Lab/Coopanion/issues`,
    advice: {
      key: "Vérifiez l'API Key sur la page Accueil des paramètres, où vous pouvez tester la connexion.",
      model: 'Vérifiez le nom du modèle sur la page Accueil des paramètres, où vous pouvez tester la connexion.',
      later: 'Le service du modèle rencontre un problème ou limite les requêtes ; réessayez dans un moment.',
    },
    open: 'Ouvrir les paramètres',
    ok: 'OK',
  },

  quit: "Quitter l'application",

  noticeLabel: "Notifications de l'app",

  status: {
    read: 'Lit', browse: 'Parcourt', memory: 'mémoire', find: 'Cherche', search: 'Recherche', write: 'Écrit', edit: 'Modifie', append: 'Complète',
    delete: 'Supprime', moveFile: 'Déplace', save: 'Enregistre', screen: "Regarde l'écran", windows: 'Regarde les fenêtres ouvertes', rightClick: 'Fait un clic droit', doubleClick: 'Double-clique', click: 'Clique',
    move: 'Déplace la souris', drag: 'Fait glisser', mouseDown: 'Enfonce le bouton de la souris', mouseUp: 'Relâche le bouton de la souris', scroll: 'Fait défiler', focus: 'Change de fenêtre', type: 'Tape', key: 'Appuie sur', wait: 'Attend',
    alarmSet: 'Règle une alarme', alarmList: 'Consulte les alarmes', alarmCancel: 'Annule une alarme',
    recallMemory: 'Recherche en mémoire', manageMemory: 'Met à jour la mémoire', lookScreen: "Regarde l'écran", lookRecentVideo: 'Revoit la séquence récente',
    webSearch: 'Recherche sur le web', webFetch: 'Lit la page web',
    pomodoroStart: 'Lance le minuteur', pomodoroPause: 'Met le minuteur en pause', pomodoroResume: 'Reprend le minuteur',
    pomodoroExtend: 'Prolonge le minuteur', pomodoroStop: 'Arrête le minuteur', pomodoroStatus: 'Consulte le minuteur',
    minutesShort: (n: number) => `${n} min`,
    plusMinutesShort: (n: number) => `+${n} min`,
    quoted: (text: string) => `« ${text} »`,
    minutesLater: (n: number) => `dans ${n} min`,
  },

  scheme: {
    name: (figure: string, preset: string) => `${figure} · ${preset}`,
    note: (figure: string, preset: string) => `Appliqué quand le compagnon passe à « ${preset} » de ${figure}`,
  },

  guide: {
    hello: "Salut ! Moi c'est Coo, et j'habite en bas de ton écran maintenant. Coo...",
    helloReply: 'Salut, Coo !',
    askName: "Je t'appelle comment ?",
    nameSend: 'Va pour ce nom',
    gotName: (name: string) => `${name}, c'est noté !`,
    askPersona: 'À ton avis, je devrais être...',
    personas: {
      coo: { label: 'Petit et curieux', line: "Qu'est-ce que c'est ? Je vais jeter un œil. Coo..." },
      grail: { label: 'Collant et gourmand', line: "Tu manges quoi ? Donne-m'en une bouchée, allez. Coo..." },
      forge: { label: 'Fiable et efficace', line: "Qu'est-ce qu'il y a à faire ? Laisse-moi faire, j'en ai pour une minute. Coo." },
      heart: { label: 'Enjoué, toujours là', line: 'Me voilà ! Je reste avec toi toute la journée. Coo !' },
      winter: { label: 'Calme et taciturne', line: '...Mm. Coo.' },
      whale: { label: 'DeepSeek Chan', line: "Bon retour ! Qu'est-ce que c'est ? Fais voir. Coo..." },
    },
    dressHint: { text: 'Tu peux changer les couleurs dans Habillage', dress: 'Habillage' },
    askRoam: "D'habitude, tu préfères que je reste tranquille ou que je bouge beaucoup ? Clique sur une carte pour voir ce que je fais.",
    roam: {
      off: { label: 'Reste sur place', level: 'Faible', line: "Alors je reste bien sage et je bouge quand tu m'appelles." },
      calm: { label: 'De temps en temps', level: 'Moyen', line: 'Je ferai un petit tour de temps en temps et je resterai tranquille le reste du temps.' },
      free: { label: 'Souvent', level: 'Élevé', line: 'Je peux courir partout. Coo... !' },
    },
    roamOk: 'Comme ça',
    roamDone: "D'accord, je ferai comme ça.",
    wakeTitle: 'Mode de réponse',
    askWake: 'Mode de réponse : quand tu me donnes un petit coup, me caresses ou me soulèves, quand est-ce que je te réponds ?',
    wake: {
      none: { label: 'Calme', note: 'Les contacts sont notés et reçoivent une réponse groupée la prochaine fois que tu parles' },
      poke: { label: 'Par défaut', note: "Ne répond qu'aux petits coups" },
      all: { label: 'Réactif', note: 'Répond à tous les contacts' },
    },

    askVendor: (first: string) => `Pour discuter avec toi, je dois me connecter à un modèle. On utilise quel service ? Si tu hésites, prends ${first}.`,
    vendorOk: 'Utiliser celui-ci',
    moreVendors: 'Plus…',
    pickModel: (model: string) => `Par défaut, j'utilise ${model} : il n'est pas cher et sait lire les images. Si tu veux un autre modèle, mets son nom à la place.`,
    modelOk: 'Utiliser celui-ci',
    askKey: (name: string) => `Colle ton API Key ${name} ici. C'est facturé à l'usage, alors fais attention aux tokens.`,
    keySend: 'Connecter',
    keyLink: (name: string) => `Pas encore de clé ? Obtiens-en une chez ${name}`,
    keyLater: 'Plus tard',
    connecting: 'Connexion…',
    keyOk: (name: string, model: string) => `Connecté à ${name}${model ? ` (${model})` : ''} ! Maintenant je peux parler. Coo...`,
    keyFail: (why: string) => `Ça ne s'est pas connecté : ${why}. Vérifie si la clé est complète et s'il reste du crédit sur le compte, puis réessaie de la coller.`,
    chatgptAsk: 'Appuie sur le bouton ci-dessous et connecte-toi à ton compte ChatGPT dans le navigateur. Ce que je dis compte dans ton forfait ChatGPT, alors pense à surveiller ton quota.',
    chatgptGo: 'Continuer avec ChatGPT',
    chatgptWaiting: "Finis de te connecter dans le navigateur et reviens, je t'attends ici.",
    chatgptFail: (why: string) => `La connexion n'a pas marché : ${why}. On réessaie ?`,
    keyAlready: (connection: string) => `Un modèle est déjà connecté (${connection}). Pratique. Coo...`,
    keySkipped: "Pas de souci, je parlerai quand tu l'auras mise. Je te redemanderai plus tard.",

    askModel: (name: string, mb: number) => `Pour comprendre ce que tu dis, je dois télécharger un modèle de reconnaissance vocale (${name}, environ ${mb} Mo). On le télécharge maintenant ?`,
    download: 'Télécharger',
    notNow: 'Pas maintenant',
    downloading: 'Je télécharge le modèle vocal. Coo...',
    downloaded: "C'est bon ! Maintenant je comprends ce que tu dis.",
    downloadFail: (why: string) => `Le téléchargement a échoué : ${why}. Tu pourras réessayer sur la page Voix des paramètres.`,
    modelLater: "D'accord. Un clic sur la page Voix des paramètres suffira pour le télécharger plus tard.",
    talk: (hint: string) => `Pour me parler : ${hint}. `,
    talkOff: "La saisie vocale est désactivée ; tu peux l'activer sur la page Voix des paramètres. ",
    talkType: "Tu peux aussi poser le pointeur sur moi et cliquer sur le bouton bulle à côté pour m'écrire.",
    gotIt: 'Compris',
    buttons: 'Pose le pointeur sur moi et quelques boutons apparaissent à côté ; un clic droit montre les mêmes, plus paramètres, pause et quitter. Choisis ceux que tu utilises le plus ; tu pourras les changer plus tard dans les paramètres.',
    ok: 'OK',
    persona: 'Mon caractère et ma façon de parler sont écrits sur la page Prompt système des paramètres. Pour me changer, modifie-la là-bas, ou dis-le-moi directement et je le ferai moi-même.',
    personaMark: 'Prompt système',
    personaOk: 'Entendu',
    finish: MAC
      ? "Tout est prêt ! Mon icône est aussi dans la barre des menus ; clique dessus si tu veux changer les réglages."
      : process.platform === 'linux'
        ? 'Tout est prêt ! Pour changer les réglages, fais un clic droit sur moi pour ouvrir le menu ; si mon icône est dans la zone de notification, tu peux aussi cliquer dessus.'
        : 'Tout est prêt ! Mon icône est aussi dans la zone de notification, en bas à droite de la barre des tâches ; clique dessus si tu veux changer les réglages.',
    go: "C'est parti",
    dress: "Habille-moi d'abord",
    back: 'Retour',
    next: 'Suivant',
    closed: "D'accord, on s'arrête là pour l'instant. Pour réentendre ma présentation, ouvre les paramètres et clique sur « Guide » dans la page Accueil.",

    askFirst: "Je ne suis pas encore connecté à un modèle ; ajoute une API Key pour que je puisse te parler. On utilise quel service ?",
    askAgain: 'Toujours pas de modèle connecté ; ajoute une API Key et je pourrai te tenir compagnie. On utilise quel service ?',
    askLater: 'Plus tard',
    noModel: "Aucun modèle n'est connecté. On en connecte un maintenant ?",
    noModelGo: 'Connecter',
    noModelLater: 'Plus tard',
  },
};

export default fr;
