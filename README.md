# AeroOps · İGA İstanbul Havalimanı (3D aprön panosu prototipi)

| 3B Apron Genel Görünüm | Stand Detayı, A-CDM & Turnaround |
|---|---|
| ![AirOps 3B apron](docs/screenshots/airops_overview.png) | ![AirOps stand detayı](docs/screenshots/airops_stand.png) |

Viktor Oddy'nin "AeroOps" konseptinden esinlenen bir havalimanı apron operasyon panosu
prototipi. Amaç gerçek bir AODB ürünü değil; "uçuş, stand ve turnaround verisi 3D sahnede nasıl
okunur" sorusunun çalışan bir cevabı. Uçuş/stand/turnaround verisi mock AODB'den gelir; **havadaki
uçak konumları ise açık ADS-B kaynağından canlı** olarak çekilir.

> Uyarı: Yerleşim (pier/stand koordinatları), uçuşlar, saatler ve KPI'lar temsilîdir. İGA İstanbul
> Havalimanı'nın gerçek apron geometrisi kullanılmamıştır. ADS-B konumları gerçektir; AODB
uçuşlarıyla eşleşme **tahminî** bir heuristiktir (aşağıya bakın).

**Dokümanlar:** ürün tanıtımı bu dosya · mühendislik devir notu [HANDOFF.md](HANDOFF.md) ·
AODB/AIDX sözleşmesi ve geçiş planı [docs/aodb-integration.md](docs/aodb-integration.md).

## Çalıştırma

```bash
bun install       # veya npm install
bun run dev       # http://localhost:5199 (port doluysa bir sonraki port)
```

Üretim derlemesi: `npm run build` (çıktı `dist/`). Test, lint ve format: `npm run test`
(Vitest), `npm run lint` (oxlint), `npm run format:check` (Prettier). Gerçek AODB snapshot'ı ile
fark raporu: `npm run shadow -- --candidate <dosya|url>`. Tip kontrolü ve dev sunucusu
doğrulaması için [HANDOFF.md](HANDOFF.md) §3'e bakın.

## Neler var

- **3D apron**: 4 pier (A–D) + 6 uzak stand, 30 stand; uçaklar, tug/bagaj trenleri, yükleyici ve
  yakıt aracı, servis yolu trafiği, taksi yolu ve pist.
- **Standa tıklama**: sahnede bir standa tıklandığında kamera o standa yaklaşır (pier'in arkasından
  değil, açık apron tarafından) ve sağ panelde o uçuşun **turnaround zaman çizelgesi** açılır.
- **Turnaround detayı**: uçuş no, havayolu, uçak tipi/tescil, rota, kapı, yolcu/bagaj, gecikme
  nedeni ve 8 adımlı zaman çizelgesi (planlanan / gerçekleşen / devam eden).
- **A-CDM hedefleri**: TOBT, TSAT, CTOT ve TTOT kartı; CTOT slot durumu (`PENDING`, `OK`,
  `AT_RISK`, `MISSED`, `NOT_REGULATED`) ve açılır 16 milestone eşlemesi. Hedefler artık
  `/api/acdm/stream` SSE feed'inden kanonik store'a uygulanır; varsayılan yerel simülatör,
  `ACDM_FEED_MODE=upstream` ile gerçek A-CDM hattı. Gerçek off-block gelince slot durumu
  yeniden türetilir.
- **ML gecikme riski**: `ml/` altındaki Python hattı sentetik AODB verisiyle 15+ dakika
  gecikme riskini tahmin eder. Seçili uçuşta `TURNAROUND RİSKİ` kartı **kalibre edilmiş**
  olasılığı, ham skoru, seçili eşik politikasını ve en etkili faktörleri gösterir. Servis
  edilen olasılık çapraz katlanmış bir kalibrasyon topluluğundan gelir (test ECE 0.033 →
  0.013); eşikler `cost_optimal` (maliyet + kapasite), `high_recall` ve `balanced`
  politikalardan biriyle validation'da seçilir. Model/veri sentetiktir; operasyonel karar
  için değil, uçtan uca ML vaka çalışması içindir. Ayrıntı: [ml/README.md](ml/README.md).
- **ML drift izleme**: Eğitim, özellik/olasılık referansını (`reference_profile.json`) üretir;
  servisteki `/drift` canlı tahmin penceresini PSI ile karşılaştırır ve gecikmeli off-block
  etiketleri geldikçe Brier/ECE'yi izler. Üst bardaki `ML İZLEME` çipi durumu (`stabil`,
  `izle`, `alarm`) gösterir; risk kartının tahminleri, uçuşun gerçek off-block'u oluşunca
  `/outcome` ile etiketlenir.
- **Sol ray**: stand listesi, pier filtresi, uçuş/şehir araması; seçim yapıldığında kamera odaklanır.
- **Canlı ADS-B katmanı**: İstanbul çevresindeki (150 nm) gerçek uçaklar sahnede callsign + irtifa +
  yer hızı etiketiyle görünür. Katman üst bardaki `CANLI` düğmesiyle açılıp kapanır; 60 saniyede bir
  yenilenir.
- **AODB eşleştirmesi**: mock AODB'de henüz park etmemiş ("yaklaşıyor") uçuşlar, canlı uçaklarla
  uçuş numarası veya havayolu koduna göre eşleştirilir. Seçili yaklaşan uçuşun panelinde gerçek
  callsign, tescil, uçak tipi, mesafe, irtifa, yer hızı ve ETA görünür; eşleşen uçak sahnede mavi
  renkte vurgulanır.  Eşleşme kurulunca panodaki uçuş kaydının numarası, tescili ve tipi canlı uçaktan güncellenir (koltuk
  sayısı yeni modele göre ölçeklenir, doluluk oranı korunur). Eşleşmenin gözlemi (`icao24`, tip,
  tescil, çağrı adı) kanonik `FlightLeg.live` alanına yazılır; AODB'nin designator, stand ve plan
  alanları değişmez, görünen kimlik bir sunum katmanı zenginleştirmesidir. Aynı uçak yaklaşmaya devam ettiği sürece bağlantı
  sabit kalır. Tip değişince turnaround planı da yeniden kurulur:
  on-block saati sabit kalır, adım aralıkları yeni tipin turnaround süresine ölçeklenir, varsa plan
  kayması korunur ve ETD son adıma göre güncellenir; gerçekleşmiş adımların zamanları değişmez.
- **KPI şeridi**: aktif uçuş, on-time %, geciken sayısı, stand doluluğu, havadaki uçak sayısı (ADS-B),
  apron sayısı.
- **Kanonik AODB/AIDX modeli**: mock kaynak artık doğrudan arayüz nesneleri değil, `FlightLeg`,
  `TurnaroundRecord`, `StandAssignment` ve `AidxEnvelope` kayıtları üretir; arayüz bunların
  projeksiyonudur. Sözleşme ve entegrasyon taslağı: [docs/aodb-integration.md](docs/aodb-integration.md).
- **Canlı feed**: saat her saniye işler; A-CDM köprüsü varsayılan olarak ~5 saniyede bir
  `AcdmTarget` veya `TurnaroundEvent` yayınlar, zamanı gelen adımlar tamamlanır. Gerçek
  A-CDM upstream'i bağlandığında aynı akış store'a uygulanır; upstream koparsa pano
  `A-CDM FEED · gecikti` gösterir ve bağlantı otomatik yeniden kurulur.

## Yapı

```
src/
  aodb/
    contract.ts        # kanonik AODB/AIDX tipleri, zarf, A-CDM hedefleri, snapshot
    reference.ts       # uçak/havayolu/rota/milestone/stand master + A-CDM 16 adım
    mockSource.ts      # kanonik mock kayıtlar + örnek AIDX mesaj kuyruğu
    projection.ts      # kanonik kayıt → arayüz modeli
    store.ts           # idempotent/sıralı kanonik store, abonelik
    feed.ts            # SSE istemcisi: /api/acdm/stream → store
    adapter.ts         # AodbAdapter sözleşmesi, normalizasyon, mock + HTTP adaptörü
    shadow.ts          # shadow mode: iki snapshot'ı karşılaştıran fark raporu
    persist.ts         # localStorage kalıcılığı: snapshot + seen + lastEventId
scripts/
  shadow.ts            # CLI: npm run shadow (mock ↔ gerçek AODB snapshot)
  viewModel.ts         # arayüz tipleri (epoch ms, hazır etiketler)
  data.ts              # projeksiyon, türetilmiş durum, demo simülasyonu
  live.ts              # ADS-B besleme hook'u, normalize/etiketleme, AODB eşleştirme
  RiskCard.tsx         # seçili uçuşu ML /predict sözleşmesine çeviren risk kartı
  App.tsx              # dashboard UI: top bar, KPI, stand rayı, turnaround paneli
  styles.css           # koyu "oyun gibi" tema
  scene/
    ApronScene.tsx     # three.js sahnesi, tıklama/raycast, kamera animasyonu, canlı trafik katmanı
    models.ts          # uçak, GSE, ADS-B işaretçisi, etiket ve apron yer işareti üreticileri
server/
  adsbProxy.ts         # /api/adsb: CORS köprüsü, normalizasyon, önbellek, sağlayıcı yedeği
  acdmFeed.ts          # /api/acdm/stream SSE köprüsü + yerel A-CDM simülatörü
ml/
  src/aeroops_ml/      # sentetik veri, sızıntısız feature'lar, model, FastAPI servisi
  reports/             # model card, metrikler, feature importance
  tests/               # veri, sızıntı, model ve API testleri
docs/
  aodb-integration.md  # AODB/AIDX sözleşmesi, mimari, akış ve geçiş planı
```

### Teknik notlar

- `three@0.186` + Vite + React + TypeScript; ek 3D kütüphanesi yok.
- 1 dünya birimi = 10 m. Uçak/GSE modelleri primitiflerden üretilir, materyaller paylaşımlıdır.
- Apron yer işaretleri tek bir `CanvasTexture` üzerine çizilir (4096 px genişlik).
- Tıklama, görünmez stand hitbox'ları üzerinden `Raycaster` ile yapılır; sürükleme ile tıklama
  ayrımı pointerdown/up mesafesiyle yapılır.
- Geliştirme modunda `window.__aeroops` altında `pickAt`, `screenPoint`, `select`, `stats`,
  `traffic`; `window.__aeroopsLive` altında canlı besleme/eşleşme özeti; `window.__aeroopsAodb`
  altında kanonik seed snapshot'ı, sayaçlar, örnek AIDX mesajı ve A-CDM hedefi vardır
  (doğrulama için).
- Kanonik seed: 30 stand, 22 bacak/dönüş/atama, 264 örnek AIDX/A-CDM mesajı (5 mesaj tipi).
  A-CDM hedefleri ve turnaround olayları açılıştan sonra `/api/acdm/stream` üzerinden güncellenir
  ve kanonik store'a uygulanır. Yalnızca ADS-B kimlik zenginleştirmesi projeksiyon katmanında
  kalır (bkz. [docs/aodb-integration.md](docs/aodb-integration.md) §5).

### A-CDM feed'i

`/api/acdm/stream` bir SSE ucudur; dev ve preview sunucusunda çalışır. Varsayılan olarak
yerel simülatör gerçek A-CDM hattı yerine geçer. Gerçek hatta geçmek için proje kökünde
`.env` oluşturun (`.env.example`'ı kopyalayın):

```ini
ACDM_FEED_MODE=upstream
ACDM_UPSTREAM_URL=https://acdm.example.com/v1/stream
ACDM_UPSTREAM_TOKEN=...   # opsiyonel, yalnızca sunucuda kalır
```

Upstream `text/event-stream` döndürmeli ve `event: acdm` (veya `message`) içinde
`AidxEnvelope` JSON'u taşımalıdır. Değişiklikten sonra dev sunucusunu yeniden başlatın.
`/api/acdm/health` modu, upstream durumunu, istemci sayısını ve son olay zamanını gösterir.
TOBT/TSAT/CTOT güncellemeleri `store.apply()` ile idempotent ve sıralı uygulanır; arayüz
yalnızca store projeksiyonunu okur.

### ML risk servisi

`ml/` altındaki Python servisi, seçili turnaround için **scheduled off-block − 30 dk**
anındaki bilgilerle 15+ dakika gecikme riskini hesaplar. Veri sentetiktir; amaç gerçek
havalimanı performansı iddiası değil, sızıntısız feature engineering + zaman bazlı doğrulama
+ API servisini göstermektir.

```bash
cd ml
uv sync --extra dev
uv run aeroops-train     # veri + model + model card
uv run aeroops-serve     # http://127.0.0.1:8000
```

Mevcut seed'de 6.954 turnaround, %9,1 geç kalma oranı; test döneminde PR-AUC 0.71, ROC-AUC
0.90, kalibre Brier 0.046 ve ECE 0.013. Varsayılan `cost_optimal` politikası test döneminde
uçuşların %9,1'ini işaretler: precision 0.635, recall 0.630. Sonuçlar `ml/reports/metrics.json`,
`ml/reports/model_card.md` ve `ml/reports/reliability.csv` içinde üretilir. Pano,
`VITE_RISK_API_URL` (varsayılan `http://127.0.0.1:8000`) üzerinden `/predict` çağırır;
`VITE_RISK_POLICY` ile eşik politikası seçilir; servis kapalıysa kart bunu açıkça gösterir.

### Canlı ADS-B nasıl çalışıyor?

Açık ADS-B servisleri tarayıcıya CORS başlığı göndermediği için doğrudan `fetch` edilemez. Vite
yapılandırmasındaki `adsbProxy()` eklentisi dev ve preview sunucusunda `/api/adsb` ucunu açar:

1. `opendata.adsb.fi` sorgulanır; hata/boş yanıt durumunda `api.adsb.lol` yedeğine geçilir.
2. Yanıt tek şemaya indirgenir: `hex, callsign, reg, type, lat, lon, altFt, onGround, gsKt, track,
   vertFpm, seenSec`.
3. Sonuç 30 sn önbelleğe alınır; kaynak tamamen düşerse 5 dakikaya kadar son iyi veri sunulur.
4. İstemci 60 sn'de bir (`document.hidden` iken bekleterek) yeniler; hata durumunda geri çekilir.

Ücretsiz/açık kaynakların anonim kullanım sınırları vardır (adsb.lol 500 istek/gün, adsb.fi için
"makul kullanım"). Sağlayıcı adı arayüzde gösterilir. **Üretimde** `/api/adsb` için kendi sunucu
fonksiyonunuz gerekir; statik dağıtımda uç bulunamazsa pano otomatik olarak mock veriye döner ve
üst barda `ADS-B KAPALI` görünür.

Sahnede en yakın 45 uçak (90 km'ye kadar) gösterilir; besleme 150 nm yarıçapı kapsar.
Hava katmanı ölçekli değildir: yatay mesafe karekök ölçekle sıkıştırılır
(`18 + √km · 11` birim), irtifa 1:500 ölçeklenir. Amaç apron çevresinde okunabilir bir trafik
resmi; hassas bir radar görünümü değil. Etiketler ve eşleşme renkleri bu yüzden bir "durum"
göstergesidir, seyrüsefer aracı değil.

Eşleştirme, alçalan veya 12.000 ft altındaki uçaklar arasından yalnızca aynı havayolu kodunu ya da
uçuş numarasını tutanları kabul eder (keyfî eşleşme yok); sonuç panelde "tahmini eşleşme" olarak
etiketlenir. Bir kez eşleşen uçak yaklaşmaya devam ettiği sürece bağlantı korunur (mesafe sıralaması
her yoklamada kimliği değiştirmez); uçak yaklaşmayı bırakınca aynı havayolundan başka bir aday
aranır. Mock AODB uçuş numaraları rastgele üretildiği için ilk eşleşmeler çoğunlukla havayolu kodu
üzerinden olur.

## Sonraki adımlar (gerçek sisteme bağlanmak için)

1. `mockSource` yerine gerçek **AODB/AIDX adapter**'ı: aynı `AodbSnapshot`/`AidxEnvelope`
   sözleşmesini uygular; geçiş adımları [docs/aodb-integration.md](docs/aodb-integration.md) §9'da.
   A-CDM feed köprüsü hazır; bu adapter'ın yanına AODB snapshot/stream hattı eklenmeli.
2. A-CDM adapter'ını gerçek protokole bağla (MQTT/AMQP, NM B2B veya havalimanı DPI);
   TOBT sahipliği, güncelleme limiti ve CTOT grace penceresi kurallarını uygula.
3. Turnaround adımlarını `advanceFlights` yerine `TurnaroundEvent`/`FlightStatus`
   mesajlarıyla store'a uygula; `advanceFlights`'ı kaldır.
4. Uçak/araç konumu için MLAT/GNSS ve apron kameralarından bilgisayarlı görü (Assaia tarzı) ile
   otomatik milestone tespiti; ADS-B'yi gerçek AODB uçuşlarıyla callsign üzerinden birebir eşleme.
5. Gerçek apron geometrisi (BIM/GIS) ve stand tipleri; körük, VDGS ve ışıklandırma katmanları.
6. Kimlik doğrulama + rol bazlı görünüm (apron şefi, yer hizmeti, AOC), denetim kaydı.
