# AeroOps · Mühendislik Devir Notu (Handoff)

Son doğrulama: **31 Ekim 2026** · Sürüm: `0.1.0` · Dil: TypeScript / React 19 / three.js 0.186

Bu dosya, projeyi devralan kişinin (veya ajanın) ilk 10 dakikada bilmesi gerekenleri toplar.
Ürün tanıtımı ve özellik listesi için [README.md](README.md); AODB/AIDX sözleşmesi ve geçiş
planı için [docs/aodb-integration.md](docs/aodb-integration.md) okunmalı.

---

## 1. TL;DR

İGA İstanbul Havalimanı için **3D aprön operasyon panosu prototipi**. Amaç ürün değil,
"uçuş + stand + turnaround verisi 3D sahnede nasıl okunur?" sorusunun çalışan cevabı.

- Uçuş/stand/turnaround verisi **mock AODB**'den gelir (deterministik seed).
- Havadaki uçaklar **gerçek ADS-B** verisinden gelir (`/api/adsb` köprüsü).
- ADS-B ile mock uçuşlar arasındaki eşleşme **tahminî heuristiktir**, kanonik veriyi değiştirmez.
- `ml/` altında **sentetik veriyle eğitilmiş** bir gecikme riski modeli ve FastAPI servisi var;
  seçili uçuşun risk kartı bu servisten beslenir. Model çıktısı operasyonel değil, CV/prototip amaçlıdır.
- A-CDM hedefleri **SSE feed**'den gelir (`/api/acdm/stream`) ve kanonik store'a uygulanır;
  varsayılan yerel simülatör, `ACDM_FEED_MODE=upstream` ile gerçek A-CDM hattı.
- Kanonik veri `src/aodb/` altında; UI `AodbStore` projeksiyonunu okur.
- ADS-B eşleşmesinin gözlemi (`icao24`, tip, tescil, çağrı adı) `AodbStore.recordLiveObservation()`
  ile kanonik `FlightLeg.live` alanına yazılır; panodaki görünen kimlik (uçuş no, tescil, koltuk)
  hâlâ sunum katmanında türetilir ve AODB'nin designator/stand/plan alanları değişmez.

Kısa durum: **çalışıyor ve derleniyor; Vitest birim testleri, oxlint, Prettier ve GitHub
Actions CI var; deploy, kimlik doğrulama ve kalıcı backend yok.** Git deposu açıldı
(`main`, ilk commit 31 Eki 2026).

---

## 2. Mevcut durum

| Konu | Durum | Not |
|---|---|---|
| `npm run build` | ✅ Geçiyor | `tsc --noEmit` + Vite |
| Dev sunucusu | ✅ Çalışıyor | Varsayılan `http://localhost:5199`; port doluysa 5200'e kayar |
| Canlı ADS-B | ✅ Doğrulandı | `adsb.fi`, HTTP 200 (26 Eki 2026 testi) |
| Mock AODB | ✅ | 30 stand, 22 bacak, 22 turnaround, 22 atama, 264 AIDX/A-CDM mesajı |
| A-CDM | ✅ Feed | `/api/acdm/stream` SSE; varsayılan sim, `ACDM_FEED_MODE=upstream` ile gerçek hat; Bearer token, duplicate ve reconnect doğrulandı |
| ML risk | ✅ | `ml/` Python hattı; 6.954 sentetik turnaround, sızıntısız feature'lar, çapraz katlanmış kalibrasyon, eşik politikaları, FastAPI `/predict`, panoda risk kartı |
| ML drift izleme | ✅ | Eğitimde referans profil; `/drift` ile PSI tabanlı özellik/tahmin kayması, `/outcome` ile gecikmeli etiket; panoda `ML İZLEME` çipi ve otomatik etiket gönderimi |
| Kanonik store | ✅ | Idempotent `AodbStore`; TOBT/TSAT/CTOT ve turnaround olaylarını uygular |
| ADS-B gözlemi | ✅ | `recordLiveObservation()` → `FlightLeg.live`; yalnızca gözlem kimliği değişince bildirim, AODB alanları korunur |
| AODB adapter | ✅ | `AodbAdapter` + `normalizeSnapshot()`; HTTP adaptörü iskelet (JSON snapshot), shadow diff CLI hazır |
| Kalıcılık | ⚠️ | `localStorage`: snapshot + idempotency defteri + `lastEventId`; yenilemede state korunur, sunucu tarafı store yok |
| 3D sahne | ✅ | 4 pier + uzak standlar, tıklama/odak, GSE, canlı trafik katmanı |
| Otomatik test (TS) | ✅ | Vitest: 44 test / 4 dosya (`src/**/*.test.ts`); ML tarafında 20 pytest testi var |
| Lint / format | ✅ | `oxlint` + Prettier. `typescript-eslint` TS 7.0'ı desteklemediği için ESLint kullanılmıyor |
| CI / deploy | ⚠️ | GitHub Actions `ci.yml`: web işi build + test + lint + format + shadow smoke, ML işi ruff + pytest · deploy adımı yok, `dist/` yerelde üretiliyor |
| Backend / auth | ⚠️ | Vite middleware: `/api/adsb` + `/api/acdm/*`; kimlik doğrulama ve kalıcılık yok |
| Git geçmişi | ✅ | `main` dalı; `dist/`, `node_modules/` ve `ml/` çıktıları hariç |

> Not: `dist/` ve `node_modules/` `.gitignore`'da. `.freebuff/` Freebuff Desktop'ın oturum
> klasörü; proje kimliği için gerekli, düzenlenmemeli.

---

## 3. Çalıştırma ve doğrulama

```bash
npm install            # veya bun install
npm run dev            # http://localhost:5199 (doluysa bir sonraki port)
npm run build          # tip kontrolü + üretim derlemesi
npm run preview        # üretim çıktısını sunar; /api/adsb burada da çalışır
npm run test           # Vitest birim testleri
npm run lint           # oxlint
npm run format:check   # Prettier denetimi (npm run format ile düzeltir)
npm run shadow         # shadow mode: mock ↔ aday AODB snapshot diff raporu
```

ML risk servisi (pano risk kartı için):

```bash
cd ml
uv sync --extra dev
uv run aeroops-train
uv run aeroops-serve   # http://127.0.0.1:8000
```

Hızlı doğrulama:

```bash
# 1) Tip + derleme
npm run build

# 2) ADS-B köprüsü (dev veya preview açıkken)
curl -s "http://localhost:5199/api/adsb?lat=41.2753&lon=28.7519&nm=150" \
  | head -c 300

# Beklenen: {"provider":"adsb.fi"|"adsb.lol","fetchedAt":...,"count":N,"aircraft":[...]}

# 3) A-CDM SSE köprüsü: önce hello, sonra acdm olayları
curl -sN "http://localhost:5199/api/acdm/stream" | head -n 8
curl -s "http://localhost:5199/api/acdm/health"

# Beklenen: mode "simulated" (veya upstream), status "live", published artıyor

# 4) ML risk servisi
curl -s http://127.0.0.1:8000/health
# Beklenen: {"status":"ok","model_loaded":true,...,"default_policy":"cost_optimal",
#            "calibration_method":"isotonic"}
curl -s http://127.0.0.1:8000/metadata | python3 -m json.tool | head -n 25
```

Tarayıcıda (`npm run dev` iken, sadece DEV modda):

```js
window.__aeroops.stats()        // sahne: uçak/canlı sayısı, kamera
window.__aeroops.pickAt(x, y)   // ekran koordinatından stand seçimi
window.__aeroopsLive            // ADS-B feed durumu + eşleşmeler + en yakın 5 uçak
window.__aeroopsAodb            // kanonik snapshot sayaçları + store/feed istatistikleri
window.__aeroopsAcdm            // A-CDM feed durumu, store sayaçları, reconnect()
```

> Bu kancalar `import.meta.env.DEV` koşuluna bağlıdır; `npm run build` / `preview` çıktısında
> bulunmazlar.

---

## 4. Mimari ve veri akışı

```
src/aodb/reference.ts   → uçak, havayolu, rota, milestone, stand master
        │
src/aodb/mockSource.ts  → deterministik açılış snapshot'ı + 264 örnek AIDX/A-CDM zarfı
        │
src/aodb/contract.ts    → kanonik tipler (FlightLeg, TurnaroundRecord, StandAssignment, zarf)
        │
src/aodb/store.ts       → AodbStore.apply(): idempotency, occurredAt sıralaması, abonelik
src/aodb/persist.ts     → localStorage: snapshot + seen + lastEventId (açılışta restore)
        │
src/aodb/projection.ts  → ISO/UTC kayıtlar → epoch ms + hazır etiketli UI modeli
        │
src/data.ts             → buildFlights(), viewFlight(), retimeTurnaround(), fmt*
        │
src/App.tsx             → useSyncExternalStore(store), feed, KPI'lar, panel
        │
src/scene/ApronScene.tsx → three.js sahnesi, raycast, kamera, ADS-B katmanı

A-CDM: upstream SSE (veya yerel simülatör)
        → server/acdmFeed.ts (/api/acdm/stream, hello/acdm/feed, replay, health)
        → src/aodb/feed.ts (EventSource, backoff, lastEventId)
        → src/aodb/store.ts (AcdmTarget / TurnaroundEvent)
        → projectAodb() → React UI

ADS-B: opendata.adsb.fi → (fallback) api.adsb.lol
        → server/adsbProxy.ts (/api/adsb, normalize + 30 sn cache)
        → src/live.ts (60 sn poll, eşleştirme, kimlik zenginleştirme)
        → App projeksiyonu + sahne

ML: sentetik AODB üretimi → feature@T-30 → zaman bazlı split
    → baseline + HGB → kalibrasyon yöntemi (validation) → çapraz katlanmış
      kalibre topluluk (train+val) → eşik politikaları (validation)
    → referans profil (drift) → joblib
    → FastAPI /predict (+?policy=), /drift, /outcome → src/RiskCard.tsx
    → src/drift.ts (pencere + gecikmeli etiket gönderimi) → ML İZLEME çipi
```

Kanonik snapshot açılışta mock'tan üretilir; sonrasında A-CDM feed'inden gelen mesajlar
`AodbStore` üzerinden bu snapshot'ı günceller. Store bellek içidir: sayfa yenilenince seed'den
yeniden kurulur, geçmiş feed mesajları kalıcı değildir. ADS-B kimlik zenginleştirmesi ve
kullanıcı seçimi store'a yazılmaz. Üretim geçişi `docs/aodb-integration.md` §9'da tarif edilir.

---

## 5. Dosya haritası

| Dosya | Sorumluluk |
|---|---|
| `src/aodb/contract.ts` | Kanonik AODB/AIDX tipleri; `AodbSnapshot`, discriminated `AidxEnvelope` |
| `src/aodb/reference.ts` | Uçak tipleri, havayolları, rotalar, 8 milestone, 30 stand geometrisi |
| `src/aodb/mockSource.ts` | `createMockAodb(now)`; `mulberry32(20261025)` ile deterministik üretim |
| `src/aodb/store.ts` | `AodbStore`: `apply()`, `recordLiveObservation()`, `getSnapshot()`, `subscribe()`, `exportState()`/`restoreState()`, sayaçlar |
| `src/aodb/persist.ts` | Kalıcılık: `loadPersisted`/`savePersisted`, TTL, debounce'lu `createPersistenceWriter` |
| `src/aodb/adapter.ts` | `AodbAdapter` sözleşmesi, `normalizeSnapshot()` kapısı, mock + HTTP adaptörleri |
| `src/aodb/shadow.ts` | Shadow mode: iki snapshot'ı alan bazında karşılaştırır, okunabilir fark raporu üretir |
| `scripts/shadow.ts` | CLI: `npm run shadow` ile mock ↔ gerçek AODB snapshot farkı |
| `src/aodb/feed.ts` | `useAcdmFeed`: SSE istemcisi, reconnect/backoff, `lastEventId` |
| `src/aodb/projection.ts` | `projectAodb()`; kanonik → `Flight`/`Stand` |
| `src/viewModel.ts` | UI tipleri (`Flight`, `Stand`, `Milestone`, `AircraftSpec`) |
| `src/data.ts` | `buildFlights`, `viewFlight`, `retimeTurnaround`, `fmt*` (advanceFlights ölü kod) |
| `src/live.ts` | `useLiveTraffic`, `matchLiveToFlights`, `applyLiveIdentity`, `ICAO_TO_IATA` |
| `src/App.tsx` | Store aboneliği, feed, panel/KPI/ray UI'ı, seçim ve odak state'i |
| `src/scene/ApronScene.tsx` | Sahne kurulumu, stand hitbox'ları, kamera animasyonu, canlı trafik |
| `src/RiskCard.tsx` | Seçili uçuşu ML API sözleşmesine çevirir, risk kartını gösterir |
| `src/scene/models.ts` | Uçak/GSE/ADS-B işaretçisi/etiket üreticileri (primitiflerden) |
| `src/styles.css` | Koyu "oyun gibi" tema, ~1150 satır |
| `server/adsbProxy.ts` | Vite plugin: `/api/adsb`, sağlayıcı yedeği, cache, normalizasyon |
| `server/acdmFeed.ts` | Vite plugin: SSE köprüsü, yerel A-CDM simülatörü, replay, health |
| `docs/aodb-integration.md` | Sözleşme, feed protokolü, akış senaryoları, güvenlik, geçiş, test |
| `ml/src/aeroops_ml/` | Sentetik veri, feature pipeline, model, FastAPI servisi |
| `ml/reports/` | Model card, metrikler, permutation importance |

---

## 6. Değişmezler (bozulmaması gereken davranışlar)

1. **Zaman:** Kanonik modelde her zaman UTC ISO 8601. Yerel saat (`Europe/Istanbul`) yalnızca
   `fmtTime` / `fmtClock` / `fmtDate` içinde üretilir.
2. **Kanonik veri store'dadır:** A-CDM feed'i `AodbStore.apply()` ile kanonik snapshot'ı
   günceller. UI seçimi store'u değiştirmez. ADS-B yalnızca `FlightLeg.live` gözlem alanını
   yazar (kimlik/plan/stand alanlarına dokunmaz); eşleşme projeksiyonu zenginleştirir.
3. **Sadece gerçek eşleşme:** Eşleştirme uçuş numarası veya havayolu kodu tutmadan yapılmaz.
   Aynı uçak yaklaşmaya devam ederse `liveHex` ile bağlantı korunur (sticky).
4. **Retime kuralları:** Uçak tipi değişince on-block sabit kalır, adım aralıkları yeni tipin
   turnaround süresine ölçeklenir, mevcut plan kayması korunur, **gerçekleşmiş adımların
   zamanları değişmez**. Herhangi bir adım gerçekleşmişse yeniden planlama yapılmaz.
5. **Eşleştirme tekilliği:** Bir uçak ve bir uçuş yalnızca bir kez eşleşir (greedy, skor sıralı).
6. **Fiyat/performans sınırı:** Sahne en yakın 45 uçağı, 90 km içinde gösterir; feed 150 nm.
   Hava katmanı coğrafi değildir (yatay √ ölçek, irtifa 1:500).
7. **Statik dağıtım:** `dist/` tek başına sunulursa `/api/adsb` yoktur; UI otomatik olarak
   `ADS-B KAPALI · mock veri` durumuna düşer. Bu bir hata değil, beklenen davranıştır.
8. **ML sızıntısı:** feature extraction yalnızca `actual_end <= cutoff` olan milestone'ları
   kullanır. `actual_off_block`, `off_block_delay_min` ve `late` feature olamaz; bu kural
   `test_features.py` ile korunur.

---

## 7. Bilinen sınırlar ve tuzaklar

- **Tek bacaklı mock turnaround:** Gerçek AODB'de gelen/giden iki `FlightLeg` vardır; mock
  yalnızca tek bacak üretir ve `TurnaroundRecord`'un bir tarafını doldurur. Sözleşme ikisini
  destekler, UI sadeleştirmesi bilinçlidir.
- **Feed bellekte:** `AodbStore` ve sunucudaki simülatör snapshot'ı kalıcı değildir. Sayfa
  yenilendiğinde store seed'den kurulur; sunucu yeniden başlarsa simülatör sıfırlanır. Gerçek
  upstream bağlanınca geçmiş olaylar için tam snapshot/reconciliation yoktur; yalnızca son 200
  olaylık SSE replay vardır.
- **SSE köprüsünde auth yok:** `/api/acdm/stream` ve `/health` prototipte açıktır. Upstream
  token'ı sunucuda kalır, fakat köprü ucuna erişim kontrolü, rate limit ve TLS sonlandırma
  üretimde eklenmelidir.
- **Simülatör gerçek veri değil:** `server/acdmFeed.ts` rastgele TOBT/TSAT/CTOT varyasyonları
  üretir; operasyonel karar için kullanılamaz. `ACDM_UPSTREAM_URL` verilmedikçe pano "A-CDM
  SİM" gösterir.
- **Drift monitörü prototip:** `/drift` penceresi bellekte ve sınırlıdır (500 gözlem);
  yalnızca tahmin üretilen uçuşları görür (tüm apronun örneklemi değil) ve kalibrasyon
  için en az 40 olgun etiket bekler. Üretimde kalıcı bir metrik deposu, alarm kanalı ve
  periyodik yeniden kalibrasyon gerekir. Sayfa yenilenince bekleyen tahmin kayıtları sıfırlanır.
- **ML modeli de sentetik:** `ml/` verisi gerçek havayolu/havalimanı performansı değildir;
  model kartı ve testler bunu açıkça belirtir. Kalibrasyon ve eşik politikası da sentetik
  veriyle türetilmiştir: 8:1 maliyet oranı ve %20 eskalasyon kapasitesi demo varsayımıdır,
  gerçek maliyet/kapasite verisiyle yeniden hesaplanmalıdır. Risk skoru karar desteği
  vitrinidir; üretimde drift izleme, periyodik yeniden kalibrasyon ve insan onayı gerekir.
- **`advanceFlights` ölü kod:** App artık çağırmıyor; turnaround ilerlemesi feed'den gelir.
  Fonksiyon temizlenebilir ama mevcut test/örnekler için bırakıldı.
- **Seed'e bağlı:** `mulberry32(20261025)` değişirse tüm mock uçuşlar/gecikmeler değişir.
  Görsel regresyon veya test yazılırken bu sabit pinlenmeli.
- **Açılış anına bağlı:** `buildFlights(Date.now())` kullanıldığı için yeniden yüklemede
  uçuş saatleri kayar; seed aynı olsa bile mutlak zamanlar farklıdır.
- **Port sürprizi:** `strictPort: false`; 5199 doluysa Vite sessizce 5200'e geçer. Test
  komutlarında portu doğrulayın. (Bu klasörde uzun süredir açık bir dev sunucusu olabilir.)
- **Sağlayıcı kotaları:** adsb.lol ~500 istek/gün, adsb.fi "makul kullanım". Sunucu 30 sn
  cache + istemci 60 sn poll ile korunuyor; poll aralığını düşürmeyin.
- **Tek JS chunk:** three.js nedeniyle ana chunk ~885 kB. Build uyarı veriyor; gerekirse
  `three` dinamik import veya manuel chunk ile ayrılmalı.
- **Sabit demo değerleri:** Hava durumu (18°, 240°/12 kt, 10 km) ve "Apron 2" KPI'sı
  hard-coded. Gerçek veri bağlanınca kaldırılmalı.
- **Adapter iskelet:** `AodbHttpAdapter` yalnızca JSON `AodbSnapshot` çeker; AIDX XML/MQTT taşıması,
  mTLS/OAuth ve stream delta yok. Shadow mode iki snapshot'ı karşılaştırır (akan mesajları değil),
  hiçbir yere yazmaz; yalnızca rapor üretir.
- **Kalıcılık istemci tarafında:** `localStorage` tek tarayıcıya bağlıdır; sekme kapatılınca
  değil ama depo temizlenince kaybolur. TTL 12 saat, yazım 1,5 sn geciktirilir. Çok cihazlı
  senaryo, sunucu tarafı store ve tam reconciliation gerektirir.- **Test kapsamı kısmi:** Vitest saf veri katmanını (`projectAodb`, `viewFlight`,
  `retimeTurnaround`, `matchLiveToFlights`, `AidxEnvelope`) ve kanonik store'u (`AodbStore.apply`,
  `recordLiveObservation`), adapter normalizasyonunu ve shadow diff'ini kapsıyor; feed, sahne ve
  UI otomatik test edilmiyor. Değişiklik sonrası `npm run build` ve tarayıcıda tıklama/eşleşme
  kontrolü yapın. `window.__aeroopsLive` hızlı bir duman testidir.
- **Lint aracı ESLint değil:** TypeScript 7.0 import edilebilir derleyici API'si yayınlamadığı için
  `typescript-eslint` çalışmıyor ("typescript-eslint does not support TS 7.0"). Bu yüzden lint
  kendi TS parser'ı olan `oxlint` ile yapılıyor; tip bilgisi gerektiren kurallar yok. TS 7 destekli
  typescript-eslint çıkınca ESLint'e geçilebilir.
- **Erişilebilirlik/mobil:** Klavye navigasyonu, odak halkaları ve dar ekran düzeni
  sistematik olarak test edilmedi.
- **Güvenlik yok:** Kimlik doğrulama, rol, audit, rate limit ve CSP yok. Prototip dışına
  çıkmadan önce `docs/aodb-integration.md` §7 uygulanmalı.

---

## 8. Öncelikli sonraki işler

### P0 — Güvenli taban (tamamlandı)
1. ✅ `git init` + ilk commit; `dist/`, `node_modules/` ve `ml/` çıktıları hariç.
2. ✅ `npm test` altyapısı (Vitest 5) ve birim testleri — bugün 68 test, 7 dosya (P0 kapanışında 44):
   - `projectAodb` alan/zaman eşlemesi (`src/aodb/projection.test.ts`),
   - `viewFlight` faz/gecikme kuralları (`src/data.test.ts`),
   - `retimeTurnaround` (on-block sabit, gerçekleşmiş adım korunur),
   - `matchLiveToFlights` (uçuş no > havayolu, sticky, tekillik),
   - `AidxEnvelope` tip daraltması ve örnek mesaj sayıları (`src/aodb/contract.test.ts`).
3. ⚠️ Lint + format kuruldu: `oxlint` + Prettier. `typescript-eslint` TS 7.0'ı desteklemediği
   için ESLint kullanılamıyor; `tsc --noEmit` derleme adımının parçası ve CI artık
   `.github/workflows/ci.yml` ile build + test + lint + format + shadow smoke çalıştırıyor.

### P1 — Kanonik store (tamamlandı)
4. ✅ `AodbStore` arayüzü: `apply(envelope)` + `snapshot()`; `messageId` idempotency,
   `occurredAt` sıralaması, bilinmeyen/geç mesaj politikası.
5. ✅ A-CDM feed'i ve `TurnaroundEvent` mesajları store'a uygulanıyor; UI yalnızca
   projeksiyonu okuyor. `advanceFlights` çağrılmıyor.
6. ✅ ADS-B gözlemi `FlightLeg.live` alanına yazılıyor (`recordLiveObservation`). Karar: kanonik
   kayda yalnızca **gözlem** taşınır; görünen kimlik (uçuş no, tescil) sunum katmanında kalır,
   çünkü eşleşme tahminîdir ve kanonik AODB kimliğini ezmemelidir.
7. ✅ AODB adapter iskeleti + shadow mode: `src/aodb/adapter.ts`, `src/aodb/shadow.ts`,
   `npm run shadow -- --candidate <dosya|url>` (`--fail-on-drift` CI kapısı). Taşıma katmanı
   (AIDX XML/MQTT, mTLS) ve akan mesaj karşılaştırması hâlâ iskelet.

### P2 — Üretim sertleştirme
8. Gerçek A-CDM adapter'ı: MQTT/AMQP veya NM B2B → `AidxEnvelope` → SSE; TOBT sahipliği,
   TSAT/CTOT güncellemeleri, slot ihlali ve TOBT güncelleme limiti. 16 milestone eşlemesi hazır.
9. ⚠️ Kısmen: istemci taraflı kalıcılık + `lastEventId` replay var (`src/aodb/persist.ts`,
   yenilemede snapshot ve uygulanmış olaylar korunuyor). Eksik: sunucu tarafı kalıcı store
   (Postgres/Redis), çok cihazlı senaryo ve halka dışına düşen olaylar için tam reconciliation.
10. `/api/acdm/stream` için auth, rate limit, CORS ve audit; upstream mTLS/token yönetimi.
11. Kimlik doğrulama, roller (apron şefi / yer hizmeti / AOC), audit.
12. Statik dağıtım için `/api/adsb` ve `/api/acdm` uçlarını ayrı sunucu fonksiyonuna taşı.
13. Gerçek apron geometrisi (BIM/GIS), körük/VDGS/ışık katmanları.
14. Performans: chunk ayırma, sahne LOD'u, mobil dokunma deneyimi.
15. ML üretimleştirme: gerçek AODB verisiyle yeniden eğitim, maliyet/kapasite verisiyle
    politika eşiklerini yeniden türetme, drift sinyallerini kalıcı metrik deposuna ve
    alarm kanalına taşıma, periyodik yeniden kalibrasyon, model versiyonlama,
    API auth/rate limit.

---

## 9. Doğrulama günlüğü (26–27 Eki 2026)

| Adım | Sonuç |
|---|---|
| `npm run build` | ✅ 30 modül; JS 885 kB (gzip 242 kB), CSS 18.58 kB |
| `npm run dev` | ✅ Vite 8.3.5; `http://localhost:5199` |
| `GET /api/adsb?...&nm=150` | ✅ HTTP 200, `provider: adsb.fi`, 46 uçak |
| Kaynak sayaçları | ✅ 30 stand / 22 bacak / 22 turnaround / 22 atama / 264 mesaj |
| A-CDM (sim) | ✅ 22 hedef; 5 mesaj tipi; 16 milestone; geçersiz hedef üretimi düzeltildi (0 invalid) |
| A-CDM (upstream) | ✅ Geçici SSE upstream + Bearer auth; `hello`/`feed` durumu, TOBT/TSAT/CTOT uygulaması, duplicate idempotency ve kopma→yeniden bağlanma doğrulandı |
| Store sözleşmesi | ✅ `applied` / `duplicate` / `stale` / `invalid` / `unknown` yolları çalışma zamanında doğrulandı |
| Tarayıcı etkileşimi | ✅ Stand seçimi, A-CDM kartı, upstream hedefleri ve 16 satırlık referans listesi kontrol edildi |
| ML testleri | ✅ `ruff` temiz; 12 pytest testi (veri, sızıntı, model, kalibrasyon, eşik politikası, API) geçti |
| ML modeli | ✅ 6.954 turnaround / 55.632 milestone; test PR-AUC 0.712, ROC-AUC 0.905, kalibre Brier 0.0455 (ham 0.0476), ECE 0.0129 (ham 0.0334) |
| ML eşik politikası | ✅ `cost_optimal` (8:1 maliyet, %20 kapasite) testte precision 0.635 / recall 0.630; `high_recall` recall 0.748; `balanced` precision 0.766 |
| ML API | ✅ `/health`, `/metadata`, `/predict?policy=...`; geçersiz politika 422 döndü; seçili A01 uçuşunda risk kartı kalibre %81 / ham %100 yüksek risk gösterdi |
| ML drift izleme | ✅ `ruff` temiz; 20 pytest testi (6'sı drift: referans profil, stabil pencere, ince pencere koruması, kayan özellik, olgunlaşan etiket, eşleşmeyen sonuç) |
| ML uçtan uca | ✅ `/predict` → kayıt (pending 1, `F-A01`), `/outcome` → eşleşme, `/drift` kalibrasyon: 1 olgun etiket, late_rate 1.0, Brier 0.0311, ECE 0.1765, durum `insufficient` (40 etiket eşiği) |
| Drift düzeltmesi | ⚠️ Canlı doğrulamada bulundu: 3 gözlemle PSI 26'ya çıkıp sahte `alarm` üretti. 30 gözlem / özellik başına 20 örnek eşiği eklendi; altında durum `insufficient` kalıyor ve alarm tetiklemiyor |
| Git + test/lint (31 Eki) | ✅ `git init` + ilk commit; Vitest 44/44 test geçti; `tsc --noEmit` + Vite derlemesi geçti; Prettier temiz; oxlint 0 hata / 1 uyarı (`drift.ts` gereksiz spread) |
| CI (31 Eki) | ✅ `.github/workflows/ci.yml` web işi test, lint, format ve shadow smoke adımlarıyla genişletildi; tüm adımlar yerelde tek tek geçti |
| CI sürüm pinleme (31 Eki) | ✅ `bun-version: 1.4.2` sabitlendi; `bun.lock` (lockfileVersion 2) `bun install --frozen-lockfile` ile temiz |
| Kalıcılık (31 Eki) | ✅ `persist.ts` + store `exportState`/`restoreState`; 6 yeni kalıcılık + 4 store testi (toplam 78) |
| ADS-B → kanonik store (31 Eki) | ✅ `recordLiveObservation()` eklendi: gözlem `FlightLeg.live`'a yazılıyor, AODB alanları korunuyor, aynı gözlem tekrarı bildirim üretmiyor; 6 store testi (Vitest toplam 50) |

Test sırasında açılan geçici 5200 dev sunucusu ve fake upstream kapatıldı. 5199 panosu ve
8000 ML API'si açık bırakıldı.

---

## 10. Açık sorular

- Hedef AODB tedarikçisi ve AIDX sürümü/taşıma protokolü (MQTT / AMQP / REST) nedir?
- TOBT/TSAT/CTOT sahipliği AODB ile A-CDM arasında nasıl paylaşılacak?
- Stand/gate master verisi hangi sistemde (AODB, RMS, BIM/GIS)?
- Pano yazma yetkisi içerecek mi (stand değiştirme, milestone düzeltme)?
- Kişisel veri politikası ve log saklama süresi?
- SLA/yedeklilik ve felaket senaryosu beklentisi?

Bu soruların yanıtları `docs/aodb-integration.md` §11'de de listelenmiştir.
