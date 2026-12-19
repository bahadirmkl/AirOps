# AODB / AIDX entegrasyon taslağı

Bu doküman, AeroOps prototipinin gerçek bir havalimanı **AODB** (Airport Operational
Database) ve **AIDX** (IATA Aviation Information Data Exchange) akışına nasıl bağlanacağını
tanımlar. Aynı zamanda prototipteki mock veri kaynağının hangi kanonik şemaya göre
üretildiğini gösterir.

> Kapsam: Bu bir **taslak** ve prototip sözleşmesidir. AIDX'in XML/XSD şemasının birebir
> kopyası değildir; gerçek AIDX mesajları bu JSON modeline indirgenir. Havalimanına göre
> AIDX sürümü, zorunlu alanlar ve taşıma protokolü değişebilir.

## 1. Bugün ne var, ne yok

| Konu | Prototipte | Gerçek entegrasyonda |
|---|---|---|
| Uçuş/stand kaydı | `src/aodb/mockSource.ts` kanonik mock kayıt üretir | AODB'den AIDX `FlightSchedule`, `StandAssignment`, `FlightStatus` |
| Turnaround olayları | Seed'de plan/gerçekleşen; demo simülasyonu UI üzerinde ilerletir | A-CDM/AODB `TurnaroundEvent` benzeri olaylar, kamera/GSE kaynakları |
| A-CDM hedefleri | `/api/acdm/stream` SSE feed'inden gelen `AcdmTarget` mesajları store'a uygulanır; varsayılan yerel simülatör, `ACDM_FEED_MODE=upstream` ile gerçek hat | A-CDM feed/DPI → adapter → SSE; TOBT sahipliği, TSAT/CTOT güncellemeleri |
| AODB store | `src/aodb/store.ts` kanonik, idempotent, sıralı store; UI `useSyncExternalStore` ile dinler | Kalıcı kanonik store (Postgres/Redis), aynı `apply()` kuralları, replay |
| ADS-B | Gerçek açık veri (`/api/adsb`) | Gözlem katmanı; AODB'nin yerine geçmez |
| Kimlik/rol/audit | Yok | Zorunlu |
| Geometri | Stilize apron | BIM/GIS tabanlı gerçek stand master verisi |

Kod tarafındaki katmanlar:

```
AODB / A-CDM / RMS  ──AIDX/XML──▶  Adapter  ──▶  Canonical store  ──▶  Projection  ──▶  UI
                                      │                 ▲
ADS-B / MLAT / kamera ────────────────┴── surveillance ──┘  (zenginleştirme, karar kaynağı değil)
```

- `src/aodb/contract.ts` — kanonik tipler, zarf, snapshot.
- `src/aodb/mockSource.ts` — kanonik mock kayıtlar + örnek AIDX zarf kuyruğu.
- `src/aodb/store.ts` — kanonik store; idempotency, sıralama, doğrulama, abonelik.
- `src/aodb/feed.ts` — SSE istemcisi; `EventSource` → store, yeniden bağlanma ve replay.
- `src/aodb/projection.ts` — kanonik kayıtlardan arayüz modeli (`src/viewModel.ts`).
- `src/aodb/reference.ts` — uçak/havayolu/rota/milestone/stand master verisi.
- `server/acdmFeed.ts` — Vite eklentisi: `/api/acdm/stream` SSE köprüsü + yerel simülatör.
- `src/data.ts` — projeksiyonu dışa açar; türetilmiş durum ve demo simülasyonu.

> **Prototip sınırı:** Seed verisi ve A-CDM feed'i kanoniktir; A-CDM hedefleri ve turnaround
> olayları artık UI state'inde değil store'da güncellenir ve arayüz yalnızca store'un
> projeksiyonunu okur. Yerel simülatör, gerçek A-CDM hattının yerine aynı sözleşmeyi üretir.
> `advanceFlights` fonksiyonu artık çağrılmıyor (ölü kod); üretimde tüm turnaround ilerlemesi
> `TurnaroundEvent`/`FlightStatus` mesajlarıyla gelir. ADS-B zenginleştirmesi bilinçli olarak
> projeksiyon katmanında kalır (§5.5).

## 2. Anahtarlar ve zaman

| Alan | Amaç | Kural |
|---|---|---|
| `messageId` | Idempotency | Aynı mesaj iki kez gelirse ikinci kez uygulanmaz |
| `flightKey` | AODB iş anahtarı | `havalimanı + operasyon günü (yerel) + designator`; ör. `IST-20261025-TK1154` |
| `legId` | Tek bacağın değişmez kimliği | AODB tarafından atanır; UI'da `Flight.id` |
| `turnaroundId` | Dönüş kaydı | Gelen/giden bacakları ve milestone'ları bağlar |
| `standId` | Stand master | Statik master veri; atama ayrı `StandAssignment` |
| `schemaVersion` | Sözleşme sürümü | Semver; kırıcı değişiklikte major |
| `occurredAt` | Olayın gerçekleşme anı | UTC, ISO 8601 |
| `source` | Veri kaynağı | `AODB`, `A-CDM`, `ADS-B`, `CV`, `MANUAL`, `MOCK` |

**Zaman kuralı:** Kanonik modelde her zaman UTC ISO 8601 kullanılır. `Europe/Istanbul`
dönüşümü yalnızca sunum katmanında (`fmtTime`, `fmtClock`) yapılır. AIDX'te yerel saat
alanları olsa bile adapter bunları UTC'ye normalize eder; DST geçişleri test edilir.

**Sürüm ayrımı:** Buradaki `schemaVersion` AeroOps kanonik sözleşmesinin sürümüdür. AIDX'in
kendi XSD/şema sürümü adapter yapılandırmasında ayrı tutulur; ikisi birbirine karıştırılmaz.

**Eşleştirme kuralı:** Uçuş eşleştirmesi yalnızca designator veya çağrı adıyla değil,
`havalimanı + gün + designator` üçlüsüyle yapılır. Aynı numaralı iki bacak (gelen/giden)
`legId` ile ayrılır. ADS-B callsign'ı tek başına anahtar değildir; yanlış pozitif üretebilir.

## 3. Kanonik kayıtlar

### 3.1 FlightLeg

```json
{
  "legId": "F-A01",
  "flightKey": "IST-20261025-TK1154",
  "airport": "IST",
  "direction": "DEPARTURE",
  "designator": { "carrier": "TK", "number": "1154" },
  "callsign": "THY1154",
  "aircraft": { "typeCode": "B77W", "model": "B777-300ER", "registration": "TC-JVH" },
  "origin": { "code": "IST", "city": "İstanbul" },
  "destination": { "code": "MAD", "city": "Madrid" },
  "scheduled": "2026-10-25T20:07:58.245Z",
  "status": "TURNAROUND",
  "standId": "A01",
  "gate": "A11B",
  "pax": 298,
  "seats": 349,
  "bags": 328,
  "delayReason": null,
  "source": "MOCK",
  "lastUpdated": "2026-10-25T20:09:58.245Z"
}
```

- `scheduled`, bacağın kendi plan zamanıdır (varışta on-block, kalkışta off-block).
- `estimated`/`actual` opsiyoneldir; gerçek olay geldikçe doldurulur.
- `live` alanı ADS-B/MLAT zenginleştirmesidir; AODB'nin sahibi olduğu alanları ezmez.

### 3.2 TurnaroundRecord

```json
{
  "turnaroundId": "TURN-A01",
  "airport": "IST",
  "flightKey": "IST-20261025-TK1154",
  "standId": "A01",
  "outboundLegId": "F-A01",
  "milestones": [
    { "code": "ON_BLOCK", "planned": "2026-10-25T20:07:58.245Z", "actual": "2026-10-25T20:08:18.245Z", "source": "MOCK" },
    { "code": "DEBOARDING", "planned": "2026-10-25T20:17:43.245Z", "source": "MOCK" }
  ],
  "acdm": {
    "tobt": "2026-10-25T21:29:38.763Z",
    "tsat": "2026-10-25T21:32:38.763Z",
    "ctot": "2026-10-25T21:48:38.763Z",
    "ttot": "2026-10-25T21:48:38.763Z",
    "tobtSource": "AODB",
    "tsatSource": "A-CDM",
    "ctotSource": "A-CDM",
    "tobtUpdates": 0,
    "taxiOutMin": 14,
    "slotStatus": "PENDING",
    "deicing": false,
    "lastUpdated": "2026-10-25T20:09:58.245Z"
  },
  "source": "MOCK",
  "lastUpdated": "2026-10-25T20:09:58.245Z"
}
```

Milestone kodları: `ON_BLOCK`, `DEBOARDING`, `CLEANING`, `CATERING`, `BAGGAGE`,
`FUELING`, `BOARDING`, `OFF_BLOCK`. Gerçek sistemde bunlara `TOBT`, `TSAT`, `CTOT`
gibi A-CDM hedefleri ve gecikme nedenleri eşlik eder. `acdm` alanı çıkış bacağının
hedeflerini taşır; her turnaround'da bulunmayabilir (`null` projeksiyon).

> Prototip sınırı: mock, her stand için tek bir `FlightLeg` üretir ve turnaround'ın
yalnızca o bacağa ait kimliğini (`inboundLegId` veya `outboundLegId`) doldurur. Gerçek
AODB'de aynı turnaround gelen ve giden iki ayrı bacak taşır; her iki alan da doludur.
Sözleşme bu iki bacağı destekler, mock ise UI'ı tek uçuş üzerinden göstermek için sadeleştirir.

### 3.3 Stand master ve atama

`StandMaster` fiziksel standı tanımlar (`standId`, pier, gate, geniş gövde, yerel
koordinat). `StandAssignment` bir uçuşu bir standa bağlar (`validFrom`, `validTo`).
Master veri ile atama ayrı tutulur; böylece atama geçmişi ve yeniden atama izlenebilir.

### 3.4 AIDX zarfı

```json
{
  "messageId": "MSG-00001",
  "schemaVersion": "1.0.0",
  "type": "FlightSchedule",
  "occurredAt": "2026-10-25T20:09:58.245Z",
  "airport": "IST",
  "source": { "system": "MOCK", "systemId": "aeroops-mock-aodb" },
  "payload": { "leg": { "...": "FlightLeg" } }
}
```

Mesaj tipleri:

| Tip | Payload | Üretici |
|---|---|---|
| `FlightSchedule` | `{ leg }` | AODB |
| `FlightStatus` | `{ flightKey, status, estimated?, actual? }` | AODB / A-CDM |
| `StandAssignment` | `{ assignment }` | AODB / RMS |
| `TurnaroundEvent` | `{ turnaroundId, flightKey, milestone }` | A-CDM / AODB / CV |
| `AcdmTarget` | `{ turnaroundId, flightKey, targets }` | A-CDM / AODB |

`TurnaroundEvent` ve `AcdmTarget` bu prototipin operasyonel uzantısıdır; AIDX'in
standart XML mesajları olarak varsayılmamalıdır. AIDX tarafında karşılıkları, havalimanının
kullandığı olay/response ve A-CDM/DPI mesajlarına eşlenir.

Zarf, `type` alanıyla `payload`'ı birbirine bağlayan bir **discriminated union**'dır:
`type: "FlightSchedule"` ise `payload` yalnızca `{ leg: FlightLeg }` olabilir. Bu,
adapter ile store arasındaki sınırda yanlış payload eşlemesini derleme zamanında yakalar.
Mock kuyruk beş tipin tamamından örnek üretir (22 schedule + 22 status + 22 atama +
176 turnaround olayı + 22 A-CDM hedefi = 264 mesaj).

### 3.5 A-CDM hedefleri ve 16 milestone

A-CDM'in dört hedef saati, çıkış bacağının planını ve slot uyumunu belirler:

| Alan | Anlam | Kural / sahiplik |
|---|---|---|
| `tobt` | Target Off-Block Time | Havayolu (AO) veya yer hizmeti (GH) günceller; varsayılan AODB/schedule + minimum turnaround |
| `tsat` | Target Start-Up Approval Time | ATC/A-CDM üretir; `tsat >= tobt` olmalı, CTOT ve pre-departure sırasını dikkate alır |
| `ctot` | Calculated Take-Off Time | ATFM slotu; havayolu değiştiremez, kaçırılırsa yeni slot gerekir |
| `ttot` | Target Take-Off Time | CTOT varsa genelde `ctot`; yoksa `tsat + taxiOutMin` |

`slotStatus`: `PENDING` (henüz değerlendirilmedi), `OK`, `AT_RISK`, `MISSED`,
`NOT_REGULATED` (CTOT yok). UI, gerçek off-block oluştuğunda durumu gerçek zamana
ve CTOT'a göre yeniden türetir; kaynak alan yalnızca başlangıç değeridir.

**16 milestone eşlemesi.** Numaralandırma tek bir kronolojik çizgi değildir; A-CDM
planlama, gelen ve giden bacak olaylarını aynı sette izler. Havalimanına göre küçük
farklar olabilir.

| # | Kod | Adım | Faz | Bizim 8 adım |
|---|---|---|---|---|
| 1 | `ATC_FPL_ACTIVATION` | ATC uçuş planı aktivasyonu | Planlama | — |
| 2 | `EOBT_MINUS_2H` | EOBT -2 saat / CTOT kontrolü | Planlama | — |
| 3 | `OUTSTATION_TAKEOFF` | Kalkış havalimanından teker kalkışı | Gelen | — |
| 4 | `LOCAL_RADAR_UPDATE` | Yerel radar güncellemesi (FIR girişi) | Gelen | — |
| 5 | `FINAL_APPROACH` | Son yaklaşma | Gelen | — |
| 6 | `LANDED` | İniş (ALDT) | Gelen | — |
| 7 | `IN_BLOCK` | Parka giriş (AIBT) | Turnaround | `ON_BLOCK` |
| 8 | `AIRCRAFT_AT_GATE` | Uçak kapıda / yer hizmetleri | Turnaround | `DEBOARDING`, `CLEANING`, `CATERING`, `BAGGAGE`, `FUELING` |
| 9 | `TOBT_UPDATE` | TOBT güncellemesi | Turnaround | — |
| 10 | `TSAT_ISSUED` | TSAT verildi | Turnaround | — |
| 11 | `BOARDING_START` | Biniş başladı (ASBT) | Turnaround | `BOARDING` |
| 12 | `AIRCRAFT_READY` | Uçak hazır (ARDT) | Turnaround | — |
| 13 | `STARTUP_REQUEST` | Motor çalıştırma talebi (ASRT) | Turnaround | — |
| 14 | `STARTUP_APPROVED` | Motor çalıştırma onayı (ASAT) | Turnaround | — |
| 15 | `OFF_BLOCK` | Off-block (AOBT) | Giden | `OFF_BLOCK` |
| 16 | `TAKEOFF` | Kalkış (ATOT) | Giden | — |

Mock hedef üretimi:

- `tobt = planlanan off-block + gecikme`; gecikme varsa kaynak `AO` veya `GH`, yoksa `AODB`.
- `tsat = tobt + 3..6 dk`; `ctot = (tsat + taxi-out) ± 8..16 dk` (uçuşun %58'i düzenli).
- `ttot = ctot ?? (tsat + taxi-out)`; `taxiOutMin` 12..20 dk.
- Slot durumu başlangıçta `PENDING`/`AT_RISK`/`NOT_REGULATED`; gerçek off-block gelince UI
  `OK`/`MISSED` olarak yeniden hesaplar.

> AIDX A-CDM hedeflerini standart olarak taşımaz. Üretimde `AcdmTarget` zarfı, A-CDM
> sisteminin DPI/TOBT/TSAT mesajlarına veya AODB'nin A-CDM entegrasyon ucuna map edilir.

## 4. AIDX eşlemesi

AIDX XML'dir; buradaki JSON, adapter tarafından üretilen kanonik projeksiyondur.
Eşleme yapılırken:

1. XSD sürümü ve isim alanı doğrulanır.
2. AIDX `FlightSchedule`/`FlightStatus` alanları `FlightLeg`e map edilir; tarihler UTC'ye
   çevrilir, designator parçalanır (`carrier` + `number` + `suffix`).
3. `StandAssignment` ayrı kayıt olarak yazılır; aynı uçuş için yeni atama gelirse
   öncekinin `validTo`'su kapatılır (versiyon/occurredAt sırasına göre).
4. AIDX'te olmayan A-CDM hedefleri (TOBT/TSAT/CTOT/TTOT) `AcdmTarget`, milestonelar
   `TurnaroundEvent` olarak ayrı kaynaklardan map edilir; kaynak `A-CDM` işaretlenir.
   `tsat >= tobt` ve CTOT varsa `ttot = ctot` kuralları store'da doğrulanır.
5. Bilinmeyen alanlar sessizce atılmaz; adapter loglar ve şema uyarısı üretir.

> AIDX'in tam XSD alan adları ve zorunlulukları havalimanı/sürüm bazında değişir.
> Üretim öncesi ilgili AODB tedarikçisinden (Amadeus, SITA, Collins, TAV Technologies,
> Veovo, ADB SAFEGATE vb.) sözleşme ve örnek mesajlar alınmalıdır.

## 5. Akış senaryoları

### 5.1 Açılış (snapshot + stream)

1. Adapter AODB'den güncel snapshot'ı çeker (REST/DB view).
2. UI snapshot ile açılır; ardından MQTT/AMQP/WebSocket stream'i dinler.
3. Stream'de gelen mesajlar `messageId` ile dedupe edilir, `occurredAt`/versiyonla
   sıralanır, kanonik store'a uygulanır.
4. UI'a yalnızca değişen projeksiyonlar (veya tam snapshot + revizyon) gönderilir.

### 5.2 Stand ataması

`StandAssignment` gelir → uçuşun `standId`/`gate` alanı güncellenir → UI'da stand
halkası ve panel yenilenir. Aynı uçuş için çakışan iki atama varsa en yeni
`validFrom`/`occurredAt` kazanır; eski atama kapatılır.

### 5.3 Turnaround

`TurnaroundEvent` (planlanan veya gerçekleşen) gelir → ilgili milestone güncellenir →
`TOBT`/`ETD` yeniden hesaplanır → gecikme ve uyarılar türetilir. Bir milestone'un
gerçekleşmesi sonraki adımların planını otomatik olarak kaydırmaz; AODB/A-CDM'in
yeni planını bekler.

`AcdmTarget` gelir → `tobt`, `tsat`, `ctot`, `ttot` ve slot durumu güncellenir. TOBT
gecikirse TOBT/TSAT ileri kayar; CTOT sabit kalır ve slot riski yeniden hesaplanır.
CTOT kaçırıldığında yeni slot alınana kadar `MISSED` gösterilir; uçuşun kalkış planı
CTOT'a göre yeniden kurulur. TOBT/TSAT kayması eski CTOT'u `TSAT + taksi` süresinden
önce bırakıyorsa adapter yeni slot almadan hedefi yayınlamaz; geçersiz sıralı mesaj
store tarafından `invalid` olarak reddedilir.

### 5.4 Canlı A-CDM feed'i (SSE) ve kanonik store

A-CDM hedefleri artık arayüzde simüle edilmez; feed'den gelen mesajlar kanonik store'a
uygulanır ve UI store'abone olur. Akış:

```
A-CDM upstream (SSE)  ──▶  server/acdmFeed.ts  ──▶  /api/acdm/stream
                                                        │ EventSource
                                                        ▼
                                            src/aodb/feed.ts (useAcdmFeed)
                                                        │ store.apply(envelope)
                                                        ▼
                                            src/aodb/store.ts  ──▶  projectAodb()  ──▶  UI
```

**Uçlar.** Köprü hem dev hem preview sunucusunda çalışır.

| Uç | Yöntem | Amaç |
|---|---|---|
| `/api/acdm/stream` | `GET text/event-stream` | Canlı zarf akışı; `hello`, `acdm` ve `feed` olayları |
| `/api/acdm/health` | `GET JSON` | Mod, upstream durumu, istemci sayısı, son olay, istatistik |

SSE çerçevesi:

```
retry: 2000

id: SIM-ACDM-m2x1-0042
event: acdm
data: {"messageId":"SIM-ACDM-...","schemaVersion":"1.0.0","type":"AcdmTarget",...}

```

- `hello`: `{ mode, provider, schemaVersion, status, serverTime }`. Bağlantı açılır açılmaz gelir.
- `acdm`: gövde doğrudan `AidxEnvelope`'dır. `id:` alanı `messageId` ile aynıdır.
- `feed`: upstream durum değişikliği (`connecting`/`live`/`offline`); veri değildir.
- `: ping` yorumları 15 saniyede bir gönderilir; proxy'lerin boş bağlantıyı kesmesini önler.

**Filtre, replay ve yeniden bağlanma.** İstemci `flightKeys` query parametresiyle yalnızca
ilgilendiği iş anahtarlarını dinleyebilir (virgülle ayrılmış; boşsa tümü). `lastEventId`
parametresi verilirse sunucu son 200 olaylık halka tamponundan bu kimlikten sonrasını
gönderir. `EventSource` koptuğunda istemci üstel geri çekilmeyle (2 sn → 30 sn) yeniden
bağlanır ve son `id`'yi taşır. Tampon dışına düşen olaylarda tam snapshot ile reconciliation
gerekir (§6).

**Store kuralları** ([store.ts](src/aodb/store.ts)):

| Durum | Davranış |
|---|---|
| `applied` | Mesaj uygulandı, `revision` arttı, dinleyiciler bilgilendirildi |
| `duplicate` | `messageId` daha önce görüldü; state değişmez |
| `stale` | Aynı varlık için `occurredAt` önceki uygulanan olaydan eski; yok sayılır |
| `unknown` | `flightKey`/`turnaroundId` store'da yok; tekrar denenebilir |
| `invalid` | Şema sürümü, alan veya A-CDM sıra kuralı hatalı; uygulanmaz |

A-CDM doğrulaması: `tsat >= tobt`, `ttot >= tsat`, `ctot` varsa geçerli ISO olmalı;
CTOT varlığında `ttot = ctot` kuralı adapter tarafından garanti edilir. Geçersiz mesaj
state'i bozmaz; feed istatistiklerinde `invalid` sayacı artar. Aynı entity için eşit
`occurredAt` kabul edilir (idempotency `messageId`'de), daha eskisi `stale` olur.

> Buradaki SSE sözleşmesi AeroOps adapter'ının dış sınırıdır; A-CDM sisteminin kendi
> protokolü değildir. MQTT/AMQP veya NM B2B kullanan gerçek kaynaklar için ayrı bir
> adapter gerekir; adapter bu uçta `AidxEnvelope` üretir.

### 5.5 Yerel simülatör ve upstream yapılandırması

Varsayılan (`ACDM_FEED_MODE=sim`) yerel simülatör, gerçek hat olmadan feed → store → UI
zincirini çalıştırır. İlk istemci bağlandığında mock AODB'den türetilmiş hedefler üzerinden
`ACDM_SIM_INTERVAL_MS` (varsayılan 5000 ms, 1–60 sn aralığına kıstırılır) aralıkla
`AcdmTarget` veya `TurnaroundEvent` üretir. Simülatör yalnızca en az bir istemci bağlıyken
çalışır; tüm istemciler ayrılınca durur. TOBT güncellemesi, TSAT kayması ve CTOT
revizyonu senaryoları dönüşümlü üretilir; slot durumu her olayda yeniden hesaplanır.
Gerçek off-block simülasyonu, sırası gelen turnaround adımını `actual` ile yayınlar.

Gerçek hatta geçmek için `.env`:

```ini
ACDM_FEED_MODE=upstream
ACDM_UPSTREAM_URL=https://acdm.example.com/v1/stream
ACDM_UPSTREAM_TOKEN=...   # opsiyonel; yalnızca sunucuda kalır
ACDM_SIM_INTERVAL_MS=5000 # yalnızca sim modunda
```

- Upstream `text/event-stream` olmalı; `event: acdm` (veya `message`) ve `AidxEnvelope`
  JSON gövdesi beklenir. `id:` varsa `messageId` olarak kullanılır.
- `ACDM_UPSTREAM_TOKEN` tarayıcıya **gönderilmez**; `Authorization: Bearer` başlığı yalnızca
  sunucudan upstream'e gider. Bu yüzden `VITE_` öneki kullanılmamalıdır.
- Upstream koparsa sunucu 15 saniyede bir yeniden bağlanır, tarayıcıya `feed` olayıyla
  `offline` bildirir; istemci bağlantısı açık kalır ve son veri `stale` olarak işaretlenir.
- Sim ve upstream arasında geçiş için sunucuyu yeniden başlatmak gerekir; `.env` değişikliği
  Vite tarafından otomatik yüklenmez.

**Doğrulama:**

```bash
curl -sN http://localhost:5199/api/acdm/stream | head -n 8
curl -s http://localhost:5199/api/acdm/health
```

Beklenen: önce `hello`, ardından periyodik `acdm` olayları; `/health` sim modunda
`"mode":"simulated"`, upstream modunda `"status":"live"` ve artan `published` sayısı.

### 5.6 ADS-B zenginleştirmesi

ADS-B yalnızca **gözlem** katmanıdır:

- Uçağın gerçek konumu, çağrı adı, tipi ve tescili `FlightLeg.live` alanına yazılır.
- Eşleşme `flightKey` + çağrı adı + zaman penceresiyle yapılır; emin olunamayan
  eşleşme "aday" olarak işaretlenir, kanonik AODB kaydı değiştirilmez.
- AODB'nin designator/stand/plan alanları ADS-B tarafından **ezilmez**.
- Veri gecikmesi, kapsama boşluğu ve yanlış callsign olasılığı UI'da belirtilir.

> Uygulama notu: Eşleşen uçağın gözlemi (`icao24`, `typeCode`, `registration`, `callsign`,
> `matchedBy`) `AodbStore.recordLiveObservation()` ile kanonik `FlightLeg.live` alanına yazılır.
> Yalnızca gözlem kimliği değiştiğinde snapshot güncellenir; aynı gözlemi tekrarlamak bildirim
> üretmez, böylece her ADS-B yoklaması yeni render tetiklemez. AODB'nin `designator`, `standId`,
> `scheduled` ve `aircraft` alanları değişmez. Panoda gösterilen uçuş numarası/tescil ise hâlâ
> sunum katmanında canlı uçaktan türetilir: eşleşme tahminîdir ve kanonik AODB kimliğini ezmez.
> `window.__aeroopsAodb` çıktısındaki `legs[].live` bu gözlemi gösterir.

### 5.7 İstemci taraflı kalıcılık ve replay

Store bellekte tutulur; sayfa yenilendiğinde kanonik snapshot ve uygulanmış olaylar
kayboluyordu. `src/aodb/persist.ts` bu kaybı tek tarayıcı ölçeğinde kapatır:

- Snapshot, idempotency defteri (`seen`), varlık sürümleri (`versions`) ve son SSE
  `lastEventId`'si `localStorage`'a `aeroops.aodb.v1` anahtarıyla yazılır.
- Yazım 1,5 sn'lik sessizlik penceresinden sonra yapılır (feed saniyede birkaç mesaj
  uygular; her mesajda senkron yazmak ana iş parçacığını meşgul eder). `pagehide` ve
  sekme gizlenince bekleyen yazım hemen uygulanır.
- Açılışta kayıt `PERSIST_TTL_MS` (12 saat) içindeyse yüklenir. Daha eski kayıt yok
  sayılır: mock seed açılış anına göre üretildiği için günler önceki snapshot saatleri
  ve bacakları kaydırmış olur.
- `lastEventId` bağlantı kurulurken sunucuya iletilir; sunucu son 200 olaylık halkadan
  kaçırılanları replay eder. Idempotency defteri de geri geldiği için replay edilen
  mesajlar ikinci kez uygulanmaz, eski `occurredAt`'ler yine `stale` sayılır.
- Kota/erişim hatasında veya 1,5 MB üstü kayıtta yazım sessizce atlanır; pano çalışmaya
  devam eder. Durum `window.__aeroopsAodb.persistence` altında görülebilir.

> Sınır: bu çözüm tek tarayıcı içindir. Çok kullanıcılı/çok cihazlı senaryo sunucu
> tarafında kalıcı store (Postgres/Redis) ve tam snapshot reconciliation gerektirir;
> SSE halkası tampon dışına düşen olayları kurtaramaz (bkz. §9 madde 9).

## 6. Güvenilirlik ve veri kalitesi

- **Idempotency:** `messageId` benzersiz; tekrar gelen mesaj yok sayılır.
- **Sıralama:** `occurredAt` + kaynak versiyonu; geç gelen olay eskiyse uygulanmaz.
- **Tutarlılık:** Snapshot başlangıçta alınır; stream'deki boşluklar periyodik
  reconciliation ile kapatılır.
- **Şema doğrulama:** XSD/JSON Schema; hatalı mesaj dead-letter kuyruğuna gider.
- **A-CDM tutarlılığı:** `tsat >= tobt`, `ttot >= tsat`, CTOT varsa `ttot = ctot`;
  TOBT güncelleme sayısı ve slot durumu denetlenir.
- **Gözlemlenebilirlik:** mesaj yaşı, son snapshot zamanı, hata oranı, dead-letter sayısı.
- **Saat dilimi:** tüm hesaplar UTC; yerel saat yalnızca gösterimde.
- **Kısmi veri:** bilinmeyen alan `null`/opsiyonel; UI "—" gösterir, uydurmaz.

## 7. Güvenlik

- AODB bağlantısı mTLS + servis kimliği (OAuth2 client credentials) ile.
- Rol bazlı yetki: apron şefi, yer hizmeti, AOC, readonly.
- Stand değişikliği gibi yazma işlemleri ayrı yetki ve audit kaydı gerektirir.
- Yolcu sayısı toplu tutulur; isim/PNR gibi kişisel veriler bu panoya girmez.
- Ağ segmentasyonu: operasyonel ağ ile kurumsal ağ arasında DMZ; secrets Vault/KMS.
- UI oturumları kısa ömürlü token + yenileme; hassas veri cache'lenmez.

## 8. Dağıtım ve entegrasyon seçenekleri

| Seçenek | Ne zaman | Not |
|---|---|---|
| AIDX over MQ (AMQP/MQTT) | AODB tedarikçisi destekliyorsa | En yaygın operasyonel akış; ordering ve DLQ gerekir |
| REST snapshot + polling | Küçük havalimanı / MVP | Düşük frekans, delta yok; idempotent değil |
| REST snapshot + WebSocket/SSE | UI'a canlı akış | Adapter state'i tutar, UI'a revizyon yayınlar |
| Veritabanı view (read-only) | AODB sağlıyorsa | Şema bağımlılığı yüksek; adapter arkasında tutulmalı |

Önerilen: **adapter servisi** (AIDX → kanonik) + **kanonik store** (Postgres/Redis) +
**projection API** (REST snapshot + WebSocket delta). UI hiçbir zaman doğrudan AODB'ye
bağlanmaz; böylece AODB kesintisi UI'ı düşürmez.

## 9. Mock'tan gerçeğe geçiş

1. **Bugün:** `mockSource` kanonik kayıtları üretir, `projection` UI'ı besler.
2. **Adapter iskeleti (tamamlandı):** `src/aodb/adapter.ts` — `AodbAdapter` sözleşmesi,
   `normalizeSnapshot()` kimlik kapısı, `MockAodbAdapter` ve `AodbHttpAdapter`. Gerçek taşıma
   (AIDX XML/MQTT, mTLS) eklenince yalnızca `loadSnapshot()` gövdesi değişir; store, projeksiyon
   ve UI aynı `AodbSnapshot` şemasını görmeye devam eder.
3. **A-CDM feed (tamamlandı):** `AcdmTarget`/`TurnaroundEvent` mesajları SSE üzerinden
   kanonik store'a uygulanıyor; UI yalnızca store projeksiyonunu okuyor. Gerçek A-CDM
   adapter'ı `ACDM_UPSTREAM_URL` arkasına bağlanır.
4. **Shadow mode (tamamlandı):** `npm run shadow -- --candidate <dosya|url>` iki snapshot'ı
   uçuş, stand, durum, A-CDM ve milestone bazında karşılaştırır (`src/aodb/shadow.ts`);
   `--fail-on-drift` CI kapısı olarak kullanılabilir, `--json` makine okunur rapor verir.
   UI hâlâ mock seed ile açılır, hiçbir kaynağa yazılmaz.
5. **Read-only geçiş:** UI gerçek kanonik store'a bağlanır; yazma yok, audit açık.
6. **Olay uygulama:** `advanceFlights` kaldırılır; `TurnaroundEvent`/`FlightStatus`
   mesajları store'a uygulanır, projeksiyon yenilenir.
7. **ADS-B enrichment:** gerçek feed eşleştirmesi kanonik `FlightLeg.live` alanına yazılır.
8. **Yetki/audit ve SLO:** roller, onay akışı, izleme, yedeklilik devreye alınır.

## 10. Test stratejisi

- **Contract testleri:** her `AidxEnvelope` tipi için geçerli/geçersiz örnekler.
- **Golden messages:** gerçek AIDX örnekleri (anonimleştirilmiş) ile snapshot üretimi.
- **Replay:** aynı mesaj dizisi iki kez uygulandığında aynı state (idempotency).
- **A-CDM:** 16 milestone eşlemesi, CTOT/TSAT/TOBT sıra kuralları, slot riski ve
  gerçek off-block sonrası `OK`/`MISSED` türetimi.
- **Feed/store:** SSE `hello`/`acdm` çerçeveleri, `messageId` tekrarı, eski `occurredAt`,
  bilinmeyen `flightKey`, geçersiz `tsat < tobt`, `lastEventId` replay ve kopma sonrası
  yeniden bağlanma. Aynı mesaj dizisi iki kez uygulandığında state aynı kalmalı.
- **Out-of-order:** eski `occurredAt`'li mesaj state'i bozmamalı.
- **Zaman dilimi:** DST geçişleri, gece yarısı, UTC→Istanbul dönüşümü.
- **Shadow diff:** mock vs gerçek uçuş/stand karşılaştırması.
- **Yük:** 5.000 uçuş/gün, 100 eşzamanlı kullanıcı, 1 sn'lik UI güncellemesi.

## 11. Açık sorular

- Havalimanının AIDX sürümü ve taşıma protokolü nedir (MQTT/AMQP/REST)?
- AODB ile A-CDM arasındaki olay sahipliği nasıl paylaşılıyor (TOBT kim günceller)?
- Stand/gate master verisi hangi sistemde (AODB, RMS, BIM/GIS)?
- Yazma yetkisi olacak mı (stand değiştirme, milestone düzeltme)?
- Kişisel veri politikası ve log saklama süresi nedir?
- Yedeklilik/SLA hedefi ve felaket senaryosu nedir?
