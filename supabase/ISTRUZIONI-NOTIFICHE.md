# Notifiche della baia — come installarle (una volta sola, ~10 minuti)

Servono 2 cose sul sito di Supabase (https://supabase.com/dashboard → progetto **Roonito**).
Nessuna chiave da copiare: le chiavi delle notifiche si creano da sole.

## 1. Le tabelle e il controllo ogni minuto

1. Menu a sinistra → **SQL Editor** → **New query**.
2. Apri il file `supabase/notifiche-baia.sql` (su GitHub), copia TUTTO e incollalo.
3. Premi **Run**. Deve dire "Success".
   - Se dà errore su `pg_cron` o `pg_net`: menu **Database → Extensions**, cerca **pg_cron** e **pg_net**, attivale, poi premi di nuovo **Run**.

## 2. Il programma delle notifiche

1. Menu a sinistra → **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Nome della funzione: **baia-notifiche** (esattamente così).
3. Cancella il codice di esempio, apri il file `supabase/functions/baia-notifiche/index.ts` (su GitHub), copia TUTTO e incollalo.
4. Premi **Deploy function**.
5. Apri la funzione → **Details** (o Settings) → spegni **Enforce JWT Verification** (Verify JWT) → **Save**.
   *Importante*: se resta acceso, le notifiche non partono.

## 3. Controllo che funzioni

In **SQL Editor** scrivi ed esegui:

```sql
select status, return_message, start_time from cron.job_run_details order by start_time desc limit 5;
```

Devono comparire righe "succeeded", una al minuto.

## 4. I corrieri

- Aprono Roonito: nella schermata del carico compare **🔔 Attiva le notifiche** → **Attiva** → **Consenti**. Arriva subito una notifica di prova.
- **iPhone**: le notifiche funzionano solo se l'app è sulla schermata Home: in Safari **Condividi → Aggiungi alla schermata Home**, poi aprire Roonito da lì e attivare.
- Android: nella notifica ci sono direttamente i pulsanti **Sì, sto caricando** / **No, sono partito**. Su iPhone si tocca la notifica e si risponde nell'app.

## Come funziona

- Dopo **20 minuti** in baia: "Stai ancora caricando?". Se **Sì**, la domanda torna dopo **10 minuti**, e così via. Se non risponde, la domanda torna lo stesso ogni 10 minuti.
- **No, sono partito**: la baia si libera subito (anche se il GPS non l'ha visto), con la riga "dalla notifica" nella cronologia.
- Quando si libera un posto (dalla notifica, dal pulsante o dal GPS): chi è **giù in attesa** riceve "🟢 Baia libera". Solo loro.
- Funziona solo per i corrieri che hanno attivato le notifiche. Per gli altri resta la chiusura automatica dopo 90 minuti.

## Per spegnere tutto

In SQL Editor: `select cron.unschedule('baia-notifiche');`
