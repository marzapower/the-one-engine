# Pianificatore del giocatore simulato — design

3 novembre 2026. Nasce dalla richiesta dell'owner di uno strumento di
calibrazione che ricavi le strategie dal gioco stesso, «il più realistico
possibile e strategicamente il più avanzato possibile», invece di seguire
ordini scritti a mano o di imitare una registrazione. Lo strumento è del
motore e generico; The One lo usa dal calibratore, il Builder potrà usarlo
sulle sue definizioni.

## Perché

Il giocatore simulato di oggi non sa dare un valore alle cose che si vogliono
calibrare. `horizon-value.ts` prezza solo gli effetti che moltiplicano o
sommano la produzione della valuta primaria su dieci minuti: moltiplicatori
del premio, drip, ripartenze, automazioni, mosse del gioco e il layer Time
valgono zero e vengono comprati come «utilità», oppure seguono l'ordine
assegnato senza ragionare. Le decisioni di prestigio sono euristiche locali
(`rate`, `estimateRate`, rapporto m'/m) e le sole logiche «aspetto perché
conviene altro» sono cablate sul gioco (`holdPrestige` per One Overflow, Carry
a gradini nelle mosse). Il risultato: i negozi dopo la Fracture e dopo la
Compression non si possono calibrare da codice, e ogni ricerca di prezzi
ottimizza per un giocatore che non esiste (la stima del 22/10 dava 4,6 giorni
alla prima Compression, l'owner ci è arrivato in 2).

Il meccanismo per confrontare rami esiste già: la regola `bestRate` gioca la
run in avanti su una copia dello stato con un motore proprio
(`RunLookahead`). Oggi serve a una sola domanda.

## Obiettivi

1. Un **pianificatore generico**: a ogni visita confronta i candidati
   (acquisti, mosse, prestigi, modo di spesa) giocando ciascuno in avanti su
   una copia e sceglie per tempo al prossimo traguardo. Nessun codice del
   gioco: candidati e traguardi derivano dallo stato e dalla definizione.
2. **Realismo come vincolo**: profilo di presenza (sessioni, visite), budget
   di gesti per visita, lungimiranza limitata (orizzonte dei rollout).
3. **Esploratore**: lo stesso pianificatore con più lungimiranza (profondità 2,
   orizzonte lungo) come tetto delle strategie, da tenere distinto dal
   giocatore di riferimento.
4. **Spiegazioni**: per ogni decisione, il registro dice cosa è stato valutato
   e perché ha vinto (tempo al traguardo di ogni candidato).
5. **Uso immediato** dal calibratore di The One (mosse iniettate) e, senza
   altro lavoro nel motore, dal Builder (le sue definizioni sono primitive del
   motore).

## Non obiettivi

- Imitare la registrazione dell'owner: serve solo come controllo una tantum.
- Un'intelligenza generale: la profondità è 1 (riferimento) o 2 (esploratore).
- Portare Sharpening e Carry nel motore come dati (TODO §1): restano mosse
  iniettate.
- Il Builder: nessuna modifica in questo giro (è fermo al motore `2e43968`).
- La ricerca dei parametri (prezzi, premi): viene dopo, con il giocatore giusto.

## Come funziona

### Obiettivo (`goals.ts`)

Un primo disegno misurava il «tempo al prossimo traguardo» (la prossima unità
o il doppio del premio pendente); nelle prove il bersaglio si spostava a ogni
visita e il prestigio veniva rinviato all'infinito. L'obiettivo adottato è il
**progresso a fine orizzonte**, confrontato in quest'ordine:

1. **Layer**, dal più alto al più basso. I prestigi si ordinano con la
   relazione di reset: P2 sta sopra P1 se la valuta di P1 ha `resetsOn` o
   `resetsEarnedOn` che include P2. Ogni layer vale `log10(1 + guadagnato +
premio pendente)`, al **picco** lungo il rollout: il pendente conta come se
   fosse incassato all'orizzonte (chi aspetta è accreditato di ciò che tiene)
   e un reset un attimo prima della fine non nasconde ciò che la run aveva.
   La scala logaritmica regge i numeri oltre 1e308.
2. **Gara della primaria**: quando la primaria raggiunge il picco toccato
   dalla linea di base (`raceMs`; per la base, quando tocca il proprio picco).
   Chi arriva prima vince; chi non arriva mai perde. Così un reset che ricresce
   più in fretta (Carry, Sharpening) viene premiato e risparmiare senza scopo no.
3. **Picco della primaria** in decadi, ultimo spareggio.

### Linea di base e scelta

- La base di una decisione è il modo di spesa corrente giocato dalla routine
  (acquisti ora, poi continuazione). Un candidato vince solo con un **guadagno
  chiaro** (`significance`: gara vinta di almeno 2 minuti, oppure picco più
  alto di almeno 0,1 decadi; i layer migliori vincono sempre). A parità resta
  la base, salvo che il candidato sia ciò che la routine farebbe comunque alla
  visita successiva (una mossa della sua lista, l'upgrade più economico fra
  quelli approvati): allora si fa subito, così la partita vera coincide con i
  rollout.
- **Orizzonte** di una decisione: `horizonFactor` (2) volte la run corrente del
  layer deciso, fra `minHorizonMs` (2 h) e `maxHorizonMs` (72 h). Un prestigio
  di layer più alto si confronta sulla run del suo layer.
- **Negozio**: con un ordine assegnato lo segue (calibrazione). Senza, la
  continuazione compra l'upgrade più economico fra quelli **approvati**, cioè
  scelti almeno una volta dal pianificatore: un upgrade che non ha mai mostrato
  un guadagno non entra nelle abitudini. È così che il pianificatore può dire
  «decorativo».
- **Mosse della continuazione** (`routineMoves`): la migliore regola semplice
  nota al gioco, non necessariamente i candidati. In The One la continuazione
  fa il Carry con la regola del gioco (Carrying On: solo quando apre un tier,
  a gradini, mai se la Fracture già paga) e affila appena può; il pianificatore
  ha in più il Carry anticipato come candidato. Con una continuazione «Carry
  appena pronto» tutti i rollout sprecavano Carry allo stesso modo e il
  confronto non lo vedeva.

### Candidati (`candidates.ts`)

Derivati dallo stato, senza codici del gioco:

- `mode:all` (compra al massimo ogni producer della valuta primaria, dal più
  alto in giù), `mode:top` (solo il più alto aperto), `mode:save` (niente
  producer finché una mossa o un prestigio non scatta, poi `top`). Il modo è
  anche l'azione immediata della visita e persiste come continuazione.
- `move:<codice>` per ogni mossa pronta fra quelle di `movePriority`.
- `upgrade:<codice>` per ogni upgrade acquistabile ora, salvo quelli di un
  ordine del negozio assegnato (che si comprano nell'ordine, come oggi).
- `prestige:<codice>` per ogni prestigio che paga almeno 1.

### Rollout (`rollout.ts`)

Copia dello stato (`structuredClone`), applica il candidato (`applyBotIntent`
esportato dall'harness) e, per un'azione immediata, anche gli acquisti del
modo corrente (ciò che il pianificatore farebbe al passo dopo), poi gioca con
la **routine** (`createRunPolicy`, la stessa del calibratore) fino
all'orizzonte: tick lunghi (`rolloutTickMs`, default 60 s a pagina aperta,
`closedTickMs` 5 min a pagina chiusa; i tratti chiusi si saltano in un colpo
con `jumpTo` dell'harness) e decisioni ogni minuto alle visite del profilo. La
routine riceve il modo di spesa (`producerMode`), le mosse di `routineMoves`
appena pronte, il prestigio del layer più basso con la regola del tasso e i
layer sotto quello deciso con la stessa regola, mai quelli sopra. Un collector
muto registra solo i picchi e la gara.

### Decisione a una visita (`planner-policy.ts`)

1. Fuori dalle visite: come la routine (solo automazioni a pagina aperta).
2. Alla visita: acquisti dell'ordine del negozio (se c'è), poi su una copia:
   a. base = modo corrente, acquisti ora, giocato dalla routine;
   b. prestigi di layer più alto: ognuno contro la propria base sull'orizzonte
   del suo layer; il primo che la batte vince subito;
   c. gli altri candidati sullo stesso orizzonte; vince chi batte la base con
   un guadagno chiaro, a parità la base o ciò che la routine farebbe comunque;
   d. se vince un'azione immediata si riparte da (a) sulla copia aggiornata
   fino al budget di gesti; un cambio di modo chiude la visita.
3. Gli intenti scelti tornano all'harness, che li applica allo stato vero (il
   motore è deterministico: stessa sequenza, stesso risultato). Alla seconda
   chiamata nello stesso istante (`redecideAfterMoves`) la policy risponde [].
4. Registro: per ogni passo orizzonte, candidati valutati con esito, scelta;
   `describeDecision` lo stampa in italiano.

### Esploratore

`depth: 2`: dentro il rollout, alla visita successiva la continuazione è di
nuovo il pianificatore (profondità 1) invece della routine. Costo × candidati:
va usato fuori dal browser, nei lotti di calibrazione. Insieme a un orizzonte
più lungo dà il tetto delle strategie.

## Costo di calcolo

Misure del 3/11 su The One, giocatore umano: un rollout costa 55–90 ms
(orizzonte 2–72 h di calendario, tick 60 s aperti e 5 min chiusi); ~9
rollout per visita; 2 giorni in ~60–75 s, 5 giorni in ~2–2,5 min. La routine
fa 10 giorni in ~5 s. Controlli: il collector dei rollout non campiona nulla;
il motore dei rollout è uno solo e valida una volta; i tratti chiusi si
saltano; `replanEveryVisits` salta la pianificazione quando la firma dei
candidati non cambia (default 1: sempre). L'esploratore (profondità 2) costa
circa i candidati × le visite del rollout in più: solo per sonde brevi.

## Vincoli

- Motore indipendente da React, Redux, Remix, database e contenuti del gioco.
- Numeri grandi con `N`/`NR`/`Decimal`; i confronti dei gradini in `number`
  solo sulle valute di prestigio (interi piccoli) e in log10 sulla primaria.
- Nessun codec nuovo, nessuna modifica allo stato salvato.
- Il calibratore esistente non cambia comportamento senza `makeBot`.

## Scelte mie, dichiarate

- Il giocatore di riferimento può guardare avanti per un orizzonte breve (un
  esperto lo fa a mente); la regola «stima dai numeri visibili» del 28/10 resta
  come profilo più cauto della routine, non come limite del metodo.
- Progresso a fine orizzonte con pendente incassato, gara della primaria e
  soglie di guadagno chiaro: parametri con default dichiarati; il passaggio
  dal «tempo al traguardo» è documentato sopra.
- Priorità ai prestigi di layer alto quando battono la propria linea di base.
- Parità: la base (meno gesti), salvo ciò che la routine farebbe comunque.
  Determinismo totale.

## Limiti noti (3/11/2026)

- Profondità 1: «aspettare per fare una mossa più grande» (affilare a 1e6
  invece che a 1e3) non è rappresentabile, perché la continuazione fa le mosse
  appena pronte; l'ordine fra due mosse sì (la scala a gradini emerge).
- Risparmiare valuta di prestigio per un upgrade caro non è rappresentabile:
  la continuazione compra gli approvati appena può.
- Prima della prima unità di prestigio decidono gara e picco della primaria:
  le prime decisioni di una run sono le più rumorose.
- Misura finale del 3/11 (contenuto del gioco a `dec1c18`, umano, 10 giorni =
  50 h aperte): routine 15 IF (ordine di riferimento) e 14 (nessun acquisto);
  pianificatore 16 IF a negozio libero e **34 IF** con l'ordine di riferimento
  (10 IF a 25 h contro 37 h), con run più lunghe che incassano premi da 2 a 13
  Fragments. Il risultato è sensibile alle soglie di guadagno chiaro e ai
  pareggi: una build precedente dava 21 e 25. Il negozio libero compra meno e
  più tardi di quanto convenga (l'abitudine parte da zero): da tarare.
- L'esploratore (profondità 2) su un giorno umano non è terminato in 35
  minuti: il costo stimato è di ore. Inutilizzabile senza potatura.
