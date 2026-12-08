/**
 * Martingale CRM : Gmail vers fiches clients
 * ------------------------------------------
 * Ce script lit ta boîte Gmail et envoie au CRM :
 *  1. les mails échangés avec les contacts qui ont une fiche (même adresse e-mail) ;
 *  2. les mails reçus d'inconnus qui passent un premier filtre ici (boîte principale seulement :
 *     ni promotions, ni réseaux sociaux, ni notifications ; ni newsletters, ni « noreply »,
 *     ni banques, transporteurs ou outils connus). Le serveur les trie ensuite : fiche créée
 *     seulement pour une vraie demande client, sinon le mail est effacé du CRM.
 * La lecture ne modifie et ne supprime aucun mail.
 * Envoi (facultatif, à activer avec « installerEnvoi ») : les devis et factures que tu envoies depuis le CRM
 * partent de cette boîte, PDF joint, et se rangent dans tes Envoyés. Rien d'autre n'est envoyé.
 *
 * INSTALLATION (une seule fois)
 * 1. Ouvre script.google.com avec le compte Google de ta boîte Martingale, puis « Nouveau projet ».
 * 2. Supprime le contenu affiché et colle tout ce fichier. Enregistre.
 * 3. Roue crantée (Paramètres du projet) > Propriétés du script > Ajouter une propriété :
 *      nom    : CRM_SECRET
 *      valeur : la même clé que celle saisie dans Supabase (secret MESSAGES_INGEST_SECRET)
 * 4. Dans la liste des fonctions en haut, choisis « installer » puis clique sur Exécuter.
 *    Google demande l'autorisation d'accéder à Gmail : accepte
 *    (écran « application non validée » : Paramètres avancés > Accéder au projet).
 * 5. Pour reprendre les six derniers mois, exécute ensuite « reprendreHistorique ».
 *
 * PLUSIEURS BOÎTES (romeo@, contact@...)
 * Refais les étapes 1 à 5 dans chaque compte Google, avec le même fichier et la même clé.
 * Un mail reçu dans deux boîtes n'est enregistré qu'une fois.
 * Si l'adresse est un simple alias qui arrive dans une boîte déjà installée, il n'y a rien à faire.
 *
 * ENSUITE, TOUT EST AUTOMATIQUE
 * - toutes les 10 minutes : les mails des 2 derniers jours
 * - chaque nuit : les 30 derniers jours (rattrape les fiches créées entre-temps)
 * Pour tout arrêter : exécute « desinstaller ».
 *
 * ENVOI DES DEVIS ET FACTURES DEPUIS CETTE BOÎTE (une seule fois)
 * 1. Colle la nouvelle version de ce fichier à la place de l'ancienne. Enregistre.
 * 2. Choisis « installerEnvoi » dans la liste des fonctions, puis Exécuter.
 *    Google redemande l'autorisation, cette fois pour envoyer des mails : accepte.
 * Ensuite, chaque minute, le script envoie les mails préparés dans le CRM (bouton « Envoyer depuis Gmail »).
 * À faire dans UNE seule boîte : celle d'où doivent partir les mails. Pour arrêter : « desinstallerEnvoi ».
 */

const CRM_URL = 'https://hduxtygzhesmclxanocj.supabase.co/functions/v1/messages-ingest';
const ENVOI_URL = 'https://hduxtygzhesmclxanocj.supabase.co/functions/v1/gmail-outbox';
const ADRESSES_PAR_RECHERCHE = 12;   // contacts regroupés dans une même recherche Gmail
const MESSAGES_PAR_ENVOI = 40;       // messages envoyés au CRM par appel
const TAILLE_MAX_TEXTE = 20000;      // caractères conservés par mail
const DUREE_MAX_MS = 5 * 60 * 1000;  // Google coupe un script à 6 minutes
const MAX_INCONNUS = 25;             // mails d'inconnus envoyés au tri par passage

// Expéditeurs jamais envoyés au tri : services, banques, transporteurs, administrations.
// Pour en ajouter : propriété du script EXCLUS, domaines séparés par des virgules.
const DOMAINES_EXCLUS = ['shopify.com', 'stripe.com', 'paypal.com', 'paypal.fr', 'qonto.com', 'pennylane.com', 'vercel.com',
  'supabase.com', 'supabase.io', 'anthropic.com', 'github.com', 'google.com', 'amazon.fr', 'amazon.com', 'facebookmail.com',
  'linkedin.com', 'instagram.com', 'apple.com', 'malt.com', 'malt.fr', 'oocl.com', 'jestocke.com', 'ups.com', 'dhl.com',
  'fedex.com', 'chronopost.fr', 'colissimo.fr', 'laposte.fr', 'urssaf.fr', 'impots.gouv.fr', 'canva.com', 'notion.so',
  'mailchimp.com', 'sendinblue.com', 'brevo.com', 'klaviyo.com', 'semrush.com', 'make.com', 'zapier.com', 'slack.com'];
const PREFIXES_EXCLUS = /^(no-?reply|ne-?pas-?repondre|donotreply|do-not-reply|notifications?|newsletters?|news|marketing|mailer-daemon|postmaster|bounces?|billing|invoices?|factur|comptab|receipts?|alerts?|security|support|team|hello)\b/;

/** À exécuter une fois : vérifie la connexion, pose les déclencheurs, fait un premier passage. */
function installer() {
  const contacts = appelCrm_('get', null);
  desinstaller();
  ScriptApp.newTrigger('synchroniser').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('rattrapageNuit').timeBased().everyDays(1).atHour(3).create();
  Logger.log('Connexion au CRM : OK. ' + (contacts.emails || []).length + ' contacts avec e-mail.');
  const bilan = envoyerPeriode_(2);
  Logger.log('Installation terminée. Premier passage : ' + JSON.stringify(bilan));
}

/** Supprime les déclencheurs de ce script. */
function desinstaller() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['synchroniser', 'rattrapageNuit'].indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t);
  });
}

/** Toutes les 10 minutes. */
function synchroniser() {
  Logger.log(JSON.stringify(envoyerPeriode_(2)));
  Logger.log(JSON.stringify(envoyerInconnus_(2)));
}

/** À la main, une fois : envoie au tri les mails d'inconnus des 14 derniers jours. */
function trierInconnusRecents() { Logger.log(JSON.stringify(envoyerInconnus_(14))); }

/** Chaque nuit. */
function rattrapageNuit() { Logger.log(JSON.stringify(envoyerPeriode_(30))); }

/** À la main : reprend les 180 derniers jours. Si le bilan indique « interrompu », relance la fonction. */
function reprendreHistorique() { Logger.log(JSON.stringify(envoyerPeriode_(180))); }

// ─────────────────────────────────────────────────────────────

function envoyerPeriode_(jours) {
  const verrou = LockService.getScriptLock();
  if (!verrou.tryLock(1000)) return { ignore: 'un passage est déjà en cours' };
  try {
    const debut = Date.now();
    const moi = mesAdresses_();
    const domaines = mesDomaines_(moi);
    const contacts = appelCrm_('get', null);
    const emails = (contacts.emails || []).filter(function (e) { return !estMoi_(e, moi, domaines); });
    const bilan = { jours: jours, contacts: emails.length, lus: 0, envoyes: 0, enregistres: 0, interrompu: false };
    if (!emails.length) return bilan;

    const connus = {};
    emails.forEach(function (e) { connus[e] = true; });
    const cache = CacheService.getScriptCache();
    const vus = {};
    let lot = [];

    const vider = function () {
      if (!lot.length) return;
      const res = appelCrm_('post', { canal: 'gmail', self: moi, messages: lot });
      bilan.envoyes += lot.length;
      bilan.enregistres += res.stored || 0;
      const marques = {};
      lot.forEach(function (m) { marques['m_' + m.gmail_id] = '1'; });
      cache.putAll(marques, 21600); // 6 h : évite de renvoyer les mêmes mails à chaque passage
      lot = [];
    };

    for (let i = 0; i < emails.length && !bilan.interrompu; i += ADRESSES_PAR_RECHERCHE) {
      const groupe = emails.slice(i, i + ADRESSES_PAR_RECHERCHE);
      const requete = '{' + groupe.map(function (e) { return 'from:' + e + ' to:' + e + ' cc:' + e; }).join(' ') + '}'
        + ' newer_than:' + jours + 'd -in:spam -in:trash -in:chats';
      let depart = 0;
      while (true) {
        const fils = GmailApp.search(requete, depart, 50);
        if (!fils.length) break;
        fils.forEach(function (fil) {
          fil.getMessages().forEach(function (msg) {
            const id = msg.getId();
            if (vus[id]) return;
            vus[id] = true;
            if (msg.isDraft() || cache.get('m_' + id)) return;
            const de = msg.getFrom() || '';
            const a = [msg.getTo(), msg.getCc()].filter(function (v) { return v; }).join(', ');
            if (!adresses_(de + ', ' + a).some(function (x) { return connus[x]; })) return;
            bilan.lus++;
            const envoyeParMoi = adresses_(de).some(function (x) { return estMoi_(x, moi, domaines); });
            lot.push({
              // Identifiant universel du mail : le même dans toutes les boîtes, donc pas de doublon
              // quand un client écrit à deux adresses Martingale à la fois.
              external_id: identifiantMail_(msg) || id,
              gmail_id: id,
              thread_id: fil.getId(),
              direction: envoyeParMoi ? 'out' : 'in',
              from: de,
              to: a,
              subject: msg.getSubject() || '',
              content: (msg.getPlainBody() || '').slice(0, TAILLE_MAX_TEXTE),
              sent_at: msg.getDate().toISOString(),
              attachments: piecesJointes_(msg)
            });
            if (lot.length >= MESSAGES_PAR_ENVOI) vider();
          });
        });
        depart += fils.length;
        if (Date.now() - debut > DUREE_MAX_MS) { bilan.interrompu = true; break; }
        if (fils.length < 50) break;
      }
    }
    vider();
    return bilan;
  } finally {
    verrou.releaseLock();
  }
}

/** Mails reçus d'inconnus : un par fil, filtrés ici, puis triés par le serveur. */
function envoyerInconnus_(jours) {
  const verrou = LockService.getScriptLock();
  if (!verrou.tryLock(1000)) return { ignore: 'un passage est déjà en cours' };
  try {
    const moi = mesAdresses_();
    const domaines = mesDomaines_(moi);
    const contacts = appelCrm_('get', null);
    const connus = {};
    (contacts.emails || []).forEach(function (e) { connus[e] = true; });
    const cache = CacheService.getScriptCache();
    const bilan = { inconnus: true, jours: jours, fils: 0, envoyes: 0, gardes: 0 };
    const requete = 'in:inbox newer_than:' + jours + 'd -from:me -in:chats -in:spam'
      + ' -category:promotions -category:social -category:updates -category:forums';
    const fils = GmailApp.search(requete, 0, 80);
    const lot = [];
    fils.forEach(function (fil) {
      if (lot.length >= MAX_INCONNUS) return;
      const msgs = fil.getMessages();
      bilan.fils++;
      // Un fil où un contact connu apparaît est déjà traité par le passage normal.
      const dejaConnu = msgs.some(function (m) {
        return adresses_([m.getFrom(), m.getTo(), m.getCc()].join(', ')).some(function (x) { return connus[x]; });
      });
      if (dejaConnu) return;
      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i];
        const id = msg.getId();
        if (msg.isDraft() || cache.get('c_' + id)) continue;
        const de = msg.getFrom() || '';
        const adresse = adresses_(de)[0] || '';
        if (!adresse || estMoi_(adresse, moi, domaines) || connus[adresse]) continue;
        if (expediteurExclu_(adresse) || envoiDeMasse_(msg)) { cache.put('c_' + id, '1', 21600); continue; }
        lot.push({
          external_id: identifiantMail_(msg) || id,
          gmail_id: id,
          from: de,
          from_name: nomDe_(de),
          to: [msg.getTo(), msg.getCc()].filter(function (v) { return v; }).join(', '),
          subject: msg.getSubject() || '',
          content: (msg.getPlainBody() || '').slice(0, 6000),
          sent_at: msg.getDate().toISOString()
        });
        break; // le premier mail de l'inconnu suffit pour décider
      }
    });
    if (lot.length) {
      const res = appelCrm_('post', { canal: 'gmail', self: moi, messages: [], candidats: lot });
      bilan.envoyes = lot.length;
      bilan.gardes = res.candidats_gardes || 0;
      const marques = {};
      lot.forEach(function (m) { marques['c_' + m.gmail_id] = '1'; });
      cache.putAll(marques, 21600);
    }
    return bilan;
  } finally {
    verrou.releaseLock();
  }
}

function expediteurExclu_(adresse) {
  const parts = String(adresse || '').toLowerCase().split(String.fromCharCode(64));
  const local = parts[0] || '', domaine = parts[1] || '';
  if (PREFIXES_EXCLUS.test(local)) return true;
  const enPlus = String(PropertiesService.getScriptProperties().getProperty('EXCLUS') || '')
    .toLowerCase().split(',').map(function (d) { return d.trim(); }).filter(function (d) { return d; });
  return DOMAINES_EXCLUS.concat(enPlus).some(function (d) { return domaine === d || domaine.slice(-(d.length + 1)) === '.' + d; });
}

/** Newsletters, envois groupés et listes : jamais envoyés au tri. */
function envoiDeMasse_(msg) {
  try {
    if (msg.getHeader('List-Unsubscribe') || msg.getHeader('List-Id')) return true;
    return /bulk|list|junk/i.test(String(msg.getHeader('Precedence') || ''));
  } catch (e) {
    return false;
  }
}

/** "Prénom Nom <adresse>" -> "Prénom Nom". */
function nomDe_(de) {
  const m = String(de || '').match(/^\s*"?([^"<]+?)"?\s*</);
  return m ? m[1].trim().slice(0, 120) : '';
}

/** Noms et tailles des pièces jointes. Le contenu des fichiers n'est pas envoyé. */
function piecesJointes_(msg) {
  try {
    return msg.getAttachments({ includeInlineImages: false, includeAttachments: true }).map(function (p) {
      return { name: p.getName(), size: p.getSize(), type: p.getContentType() };
    });
  } catch (e) {
    return [];
  }
}

/** "Prénom Nom <a@b.fr>, c@d.fr" -> ["a@b.fr", "c@d.fr"] */
function adresses_(texte) {
  return String(texte || '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || [];
}

/** Ton adresse et tes alias d'envoi : servent à distinguer « envoyé » de « reçu ». */
function mesAdresses_() {
  const liste = [Session.getEffectiveUser().getEmail()].concat(GmailApp.getAliases());
  return liste.filter(function (v) { return v; }).map(function (v) { return v.toLowerCase(); });
}

/** Domaines de l'entreprise (martingaleparis.fr) : un mail parti de n'importe quelle adresse du domaine est « envoyé ». */
const MESSAGERIES_PUBLIQUES = ['gmail.com', 'googlemail.com', 'outlook.com', 'outlook.fr', 'hotmail.com', 'hotmail.fr',
  'live.fr', 'live.com', 'yahoo.com', 'yahoo.fr', 'icloud.com', 'me.com', 'orange.fr', 'wanadoo.fr', 'free.fr',
  'sfr.fr', 'laposte.net', 'bbox.fr', 'proton.me', 'protonmail.com'];
function mesDomaines_(moi) {
  const domaines = [];
  moi.forEach(function (adresse) {
    const d = adresse.split('@')[1];
    if (d && MESSAGERIES_PUBLIQUES.indexOf(d) === -1 && domaines.indexOf(d) === -1) domaines.push(d);
  });
  return domaines;
}
function estMoi_(adresse, moi, domaines) {
  return moi.indexOf(adresse) !== -1 || domaines.indexOf(String(adresse).split('@')[1]) !== -1;
}

/** En-tête Message-ID du mail, identique dans toutes les boîtes qui le reçoivent. */
function identifiantMail_(msg) {
  try {
    return String(msg.getHeader('Message-ID') || '').trim().slice(0, 200);
  } catch (e) {
    return '';
  }
}

function appelCrm_(methode, donnees) {
  const cle = PropertiesService.getScriptProperties().getProperty('CRM_SECRET');
  if (!cle) throw new Error('Propriété CRM_SECRET manquante : Paramètres du projet > Propriétés du script.');
  const options = { method: methode, headers: { 'x-crm-secret': cle }, muteHttpExceptions: true };
  if (donnees) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(donnees);
  }
  const reponse = UrlFetchApp.fetch(CRM_URL, options);
  const code = reponse.getResponseCode();
  if (code === 401) throw new Error('Clé refusée par le CRM : CRM_SECRET ne correspond pas au secret saisi dans Supabase.');
  if (code === 503) throw new Error('Le secret MESSAGES_INGEST_SECRET n\'est pas encore enregistré dans Supabase.');
  if (code !== 200) throw new Error('Le CRM a répondu ' + code + ' : ' + reponse.getContentText().slice(0, 200));
  return JSON.parse(reponse.getContentText());
}

/* ── ENVOI DES DEVIS ET FACTURES ───────────────────────────────────────────── */

/** À exécuter une fois, dans la boîte d'où doivent partir les devis et factures. */
function installerEnvoi() {
  desinstallerEnvoi();
  ScriptApp.newTrigger('envoyerDocuments').timeBased().everyMinutes(1).create();
  const bilan = envoyerDocuments();
  Logger.log('Envoi depuis Gmail activé pour ' + Session.getEffectiveUser().getEmail() + '. Premier passage : ' + JSON.stringify(bilan));
}

function desinstallerEnvoi() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'envoyerDocuments') ScriptApp.deleteTrigger(t);
  });
}

/** Chaque minute : prend les mails préparés dans le CRM et les envoie, PDF joint. */
function envoyerDocuments() {
  const moi = Session.getEffectiveUser().getEmail();
  const reponse = appelEnvoi_({ action: 'claim', mailbox: moi });
  const bilan = { envoyes: 0, erreurs: 0 };
  const items = reponse.items || [];
  const signature = items.length ? signatureGmail_() : '';
  items.forEach(function (m) {
    try {
      const pdf = Utilities.newBlob(Utilities.base64Decode(m.pdf_base64), 'application/pdf', m.filename);
      // Ta signature Gmail en bas du mail. Sans signature dans Gmail, celle du CRM.
      const html = texteEnHtml_(m.body) + (signature
        ? '<div><br></div><div dir="ltr" class="gmail_signature">' + signature + '</div>'
        : (m.signature_text ? texteEnHtml_(m.signature_text) : ''));
      const texte = m.body + (m.signature_text ? '\n\n' + m.signature_text : '');
      GmailApp.sendEmail(m.to, m.subject, texte, { attachments: [pdf], htmlBody: html });
      appelEnvoi_({ action: 'done', id: m.id, ok: true });
      bilan.envoyes++;
    } catch (e) {
      appelEnvoi_({ action: 'done', id: m.id, ok: false, error: String((e && e.message) || e) });
      bilan.erreurs++;
    }
  });
  return bilan;
}

// Signature de la boîte, lue dans les réglages Gmail (service avancé « Gmail API » à ajouter dans Services).
// Gardée 6 heures en mémoire : une signature modifiée dans Gmail est reprise au plus tard 6 heures après.
function signatureGmail_() {
  const cache = CacheService.getScriptCache();
  const gardee = cache.get('signature_gmail');
  if (gardee !== null) return gardee;
  let signature = '';
  try {
    const moi = Session.getEffectiveUser().getEmail().toLowerCase();
    const adresses = Gmail.Users.Settings.SendAs.list('me').sendAs || [];
    const choix = adresses.filter(function (a) { return String(a.sendAsEmail).toLowerCase() === moi; })[0]
      || adresses.filter(function (a) { return a.isDefault; })[0];
    signature = (choix && choix.signature) || '';
  } catch (e) {
    signature = '';
  }
  cache.put('signature_gmail', signature, 21600);
  return signature;
}

/** Pour vérifier : affiche la signature Gmail que le script ajoutera. N'envoie rien. */
function verifierSignature() {
  CacheService.getScriptCache().remove('signature_gmail');
  const s = signatureGmail_();
  Logger.log(s
    ? 'Signature Gmail trouvée : ' + s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
    : 'Aucune signature Gmail trouvée (ou service Gmail API absent) : le CRM mettra la sienne.');
}

// Le texte du CRM, mis en forme comme un mail écrit dans Gmail
function texteEnHtml_(texte) {
  const echappe = String(texte).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return '<div dir="ltr" style="font-family:Arial,Helvetica,sans-serif;font-size:small">'
    + echappe.split(/\n{2,}/).map(function (p) { return '<p style="margin:0 0 1em">' + p.replace(/\n/g, '<br>') + '</p>'; }).join('')
    + '</div>';
}

function appelEnvoi_(donnees) {
  const cle = PropertiesService.getScriptProperties().getProperty('CRM_SECRET');
  if (!cle) throw new Error('Propriété CRM_SECRET manquante : Paramètres du projet > Propriétés du script.');
  const reponse = UrlFetchApp.fetch(ENVOI_URL, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(donnees),
    headers: { 'x-crm-secret': cle }, muteHttpExceptions: true
  });
  const code = reponse.getResponseCode();
  if (code === 401) throw new Error('Clé refusée par le CRM : CRM_SECRET ne correspond pas au secret saisi dans Supabase.');
  if (code !== 200) throw new Error('Le CRM a répondu ' + code + ' : ' + reponse.getContentText().slice(0, 200));
  return JSON.parse(reponse.getContentText());
}
