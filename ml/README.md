# AeroOps ML — Turnaround Delay Intelligence

Bu klasör, AeroOps panosunun **veri/ML** tarafıdır. Amaç yalnızca bir model
eğitmek değil; ham operasyon olaylarından **sızıntısız özellikler** üretip,
zaman bazlı doğrulama yapan ve bunu bir API üzerinden sunan uçtan uca bir hat
kurmaktır.

> **Veri sentetiktir.** Gerçek havayolu veya havalimanı performansı değildir.
> Model, operasyonel karar desteği için bir vitrindir; otomatik dispatch veya
> güvenlik-kritik bir sistem değildir.

## Ne yapıyor?

1. 90 günlük sentetik AODB/turnaround verisi üretir.
2. Her uçuş için **scheduled off-block − 30 dakika** anındaki bilgiyle özellik
   çıkarır.
3. Etiket: `actual_off_block - scheduled_off_block >= 15 dakika`.
4. Zaman bazlı train/validation/test ayrımı yapar.
5. Prior baseline, kural tabanlı baseline, lojistik regresyon ve histogram
   gradient boosting modellerini karşılaştırır.
6. Validation PR-AUC'una göre modeli seçer; kalibrasyon yöntemini (sigmoid /
   izotonik) yine validation döneminde seçer.
7. Servis edilen modeli **çapraz katlanmış kalibre topluluk** olarak train +
   validation üzerinde yeniden eğitir; eşik politikalarını validation'da seçer
   ve test döneminde bir kez değerlendirir.
8. `model.joblib`, `metrics.json`, `model_card.md`, `reliability.csv`,
   `reference_profile.json` ve feature importance raporlarını üretir.
9. FastAPI ile `/predict`, `/health`, `/metadata`, `/drift` ve `/outcome`
   uçlarını açar; `/predict` `?policy=cost_optimal|high_recall|balanced` kabul
   eder.
10. Canlı tahmin trafiğini eğitim referansıyla karşılaştırıp özellik/tahmin
    kaymasını (PSI) ve gecikmeli etiketlerle kalibrasyonu izler.

## Hızlı başlangıç

```bash
cd ml
uv sync --extra dev
uv run aeroops-train
uv run aeroops-serve
```

Varsayılanlar:

- Veri: `ml/data/processed/`
- Model artifact: `ml/artifacts/model.joblib`
- Raporlar: `ml/reports/metrics.json`, `ml/reports/model_card.md`,
  `ml/reports/reliability.csv`, `ml/reports/reference_profile.json`
- API: `http://127.0.0.1:8000`

Örnek:

```bash
curl -s http://127.0.0.1:8000/health
curl -s http://127.0.0.1:8000/metadata
```

`POST /predict` gövdesi, bir turnaround'ın static alanlarını ve milestone
listesini taşır. `prediction_time` verilmezse `scheduled_off_block - 30 dk`
kullanılır. Yanıt kalibre `risk_score`, teşhis için `raw_risk_score`, `policy`,
`threshold` ve `risk_band` alanlarını içerir. Politika seçmek için:

```bash
curl -s -X POST "http://127.0.0.1:8000/predict?policy=high_recall" \
  -H 'content-type: application/json' -d @payload.json
```

Tam örnek için `ml/tests/test_service.py` içindeki payload'a bakın.

### Pano entegrasyonu

React panosundaki `src/RiskCard.tsx`, seçili uçuşu `/predict` sözleşmesine
çevirir. Varsayılan API adresi `http://127.0.0.1:8000`; farklıysa:

```ini
VITE_RISK_API_URL=http://127.0.0.1:8000
VITE_RISK_POLICY=cost_optimal   # cost_optimal | high_recall | balanced
```

API çalışmıyorsa kart "ML · çevrimdışı" gösterir; pano çalışmaya devam eder.
CORS varsayılan olarak localhost/127.0.0.1 origin'lerine açıktır; üretimde
API'yi aynı origin veya kimlik doğrulamalı bir gateway arkasına alın.

## Sızıntı kontrolü

En kritik kural: **cutoff'tan sonra gerçekleşen hiçbir milestone modele
girmez.** `actual_end <= cutoff` olmayan olaylar “henüz gerçekleşmemiş” sayılır.
`actual_off_block`, `off_block_delay_min` ve `late` yalnızca etiket/analiz
içindir; `FEATURE_COLUMNS` içinde yer almaz. `test_features.py` gelecekteki
actual zamanları değiştirip özelliklerin aynı kaldığını doğrular.

Zaman bölmesi de kronolojiktir: test dönemi, eğitim döneminden sonraki
günlerden oluşur. Rastgele split, gerçek operasyonda olmayan bir sızıntı
yaratırdı.

## Özellik grupları

- **Uçuş/stand:** havayolu, uçak tipi, stand, pier, uzak stand, koltuk, yolcu,
  bagaj, doluluk oranı
- **Hava:** weather score, rüzgâr, görüş, sıcaklık
- **Plan:** planlanan turnaround süresi, taksi süresi, saat, hafta sonu
- **A-CDM:** CTOT var mı, CTOT'a kalan süre, planlanan off-block'a göre fark
- **İlerleme:** tamamlanan adım sayısı, ilerleme oranı, geciken planlı adımlar,
  kalan planlı süre, slack
- **Gecikme sinyali:** şu ana kadarki maksimum/toplam/ortalama gecikme, son
  tamamlanan adımın gecikmesi
- **Yük:** cutoff anında aktif turnaround sayısı
- **Takvim:** saat ve gün; hour sin/cos ile döngüsel kodlama

## Neden baseline?

Sadece “model AUC 0.80” demek yeterli değildir. Baseline'lar, modelin gerçekten
bir şey öğrenip öğrenmediğini gösterir:

- **Prior baseline:** eğitim setindeki pozitif oranı herkese verir.
- **Kural baseline:** gözlenen gecikme, geciken planlı adımlar, slack, de-icing
  ve aktif yükten şeffaf bir risk skoru üretir.

Model bu baseline'ları geçmiyorsa, üretime alınmamalıdır.

## Metrikler

Sınıf dengesizliği ve operasyonel maliyet nedeniyle birincil metrik
**PR-AUC**'dur. Ayrıca ROC-AUC, Brier, ECE, precision, recall, F1 ve confusion
matrix raporlanır. Test seti yalnızca son değerlendirme için kullanılır.

### Kalibrasyon

Servis edilen olasılıklar **çapraz katlanmış** bir topluluktan gelir: her biri
kronolojik bir fold'da eğitilmiş bir model ve o fold'un ayrılmış parçasında
eğitilmiş kendi kalibratörü. Tahmin, fold modellerinin ortalamasıdır; böylece
her olasılık, kendi skor dağılımını görmüş bir kalibratörden çıkar.

Tek bir kalibratörü out-of-fold skorlarla eğip tüm veriyle yeniden eğitilmiş
modele uygulamak bu veri setinde **transfer olmuyor**: yeniden eğitilen model
daha keskin olduğu için Brier ve ECE belirgin şekilde kötüleşiyordu (denendi:
Brier 0.0476 → 0.0676, ECE 0.0334 → 0.0892). Kalibratörü fold modelinin yanında
tutmak bu kaymayı ortadan kaldırır.

Yöntem seçimi validation döneminde yapılır (izotonik bu seed'de seçildi) ve
sonuç test döneminde dürüstçe ölçülür:

| Skor | Test Brier | Test ECE |
|---|---:|---:|
| Ham model | 0.0476 | 0.0334 |
| Kalibre | **0.0455** | **0.0129** |

`reports/reliability.csv` bin bazlı güvenilirlik tablosunu içerir.

### Eşik politikası

Eşik teknik bir "0.5" değil, bir karar kuralıdır. Üç politika validation
döneminde seçilir ve test döneminde raporlanır:

| Politika | Test eşiği | Precision | Recall | Uyarı oranı | Kaçırılan | Yanlış alarm |
|---|---:|---:|---:|---:|---:|---:|
| `cost_optimal` (varsayılan) | 0.208 | 0.635 | 0.630 | %9,1 | 47 | 46 |
| `high_recall` | 0.097 | 0.497 | 0.748 | %13,9 | 32 | 96 |
| `balanced` | 0.313 | 0.766 | 0.567 | %6,8 | 55 | 22 |

- `cost_optimal`, bir gecikmeyi kaçırmanın maliyetini (varsayılan 8:1) yanlış
alarm maliyetine karşı tartar, ama **eskalasyon kapasitesi** sınırı içinde
(varsayılan: uçuşların en fazla %20'si). Saf maliyet minimizasyonu "hemen her
şeyi işaretle" noktasına kayar ve vardiya amirinin kapasitesini aşar.
- `high_recall`, recall ≥ 0.85 kısıtıyla precision'ı maksimize eder.
- `balanced`, F1'i maksimize eder (nötr referans).

Tüm politika parametreleri CLI'dan değiştirilebilir:

```bash
uv run aeroops-train --miss-cost 8 --false-alarm-cost 1 --recall-floor 0.85 --max-alert-rate 0.20
```

> Politika eşikleri validation'da seçildiği için test döneminde recall/precision
> kayabilir (dönem geç kalma oranı: validation %17,5, test %9,2). Bu kayma
> gizlenmez; model kartında iki kolon birlikte raporlanır.

## Drift izleme

İyi bir test skoru, modelin yarın da doğru kalacağı anlamına gelmez. Eğitim
`reports/reference_profile.json` dosyasını üretir: eğitim döneminden özellik
çeyreklikleri ve kategori payları, servis edilen modelin validation dönemi
olasılık histogramı ve validation Brier/ECE referansı.

Servis edilen `/predict` çağrıları bu referansla karşılaştırılır:

| Sinyal | Nasıl ölçülür? | İzle / alarm |
|---|---|---|
| Özellik kayması | Özellik başına PSI (+ standardize ortalama kayması) | 0.10 / 0.25 |
| Tahmin kayması | Servis olasılıklarının PSI'si | 0.10 / 0.25 |
| Kalibrasyon | Olgun etiketlerle Brier ve ECE | Brier referansın 1,5 katı / ECE ≥ 0.10 |

**Küçük örneklem koruması:** PSI az sayıda gözlemde güvenilmezdir; 3 gözlemle
tek bir kategori farkı bile onlarca puanlık sahte "kayma" üretir. Bu yüzden 30
gözlem (ve özellik başına 20 örnek) birikene kadar durumlar `insufficient`
kalır ve alarm tetiklemez. Aynı şekilde kalibrasyon, 40 olgun etiketten önce
`insufficient` sayılır.

```bash
curl -s http://127.0.0.1:8000/drift | python3 -m json.tool | head -n 30

# Etiket olgunlaşınca (AODB/A-CDM adapter'ı veya pano) bildir:
curl -s -X POST http://127.0.0.1:8000/outcome \
  -H 'content-type: application/json' \
  -d '{"turnaround_id":"IST-...","actual_off_block":"2026-10-27T16:40:00Z","scheduled_off_block":"2026-10-27T16:35:00Z"}'
```

`late` alanı verilmezse etiket, eğitimdeki aynı kuralla hesaplanır
(`actual_off_block - scheduled_off_block >= 15 dk`). Yalnızca bir tahminle
eşleşen sonuçlar canlı Brier/ECE'ye girer; eşleşmeyenler ayrı sayılır.

`/predict` çağrıları panodaki risk kartından geldiği için pencere **seçilen
uçuşların örneklemidir**, tüm apronun tamamı değil. Pencere bellekte ve
sınırlıdır (varsayılan 500 gözlem); kalibrasyon en az 40 olgun etiketten sonra
anlamlı sayılır. Bu bir üretim gözlemlenebilirlik deposu değil, uçtan uca
izleme hattının çalışan vitrinidir.

Pano üst barındaki `ML İZLEME` çipi durumu gösterir; risk kartının ürettiği
tahminler kaydedilir ve uçuşun gerçek off-block'u oluşunca `/outcome` otomatik
gönderilir. Tarayıcıdan doğrulama: `window.__aeroopsDrift`.

## Neden bu proje CV'de güçlü?

- Gerçek zamanlı veri sözleşmesi ve event-driven düşünme
- Sızıntısız feature engineering
- Zaman bazlı doğrulama ve baseline karşılaştırması
- Model seçimi, çapraz katlanmış kalibrasyon ve operasyonel eşik politikası
- FastAPI ile servisleştirme
- Model card, sınırlar ve tekrarlanabilir raporlama
- Havalimanı/A-CDM gibi alan bilgisi gerektiren bir domain

## Sınırlar

- Sentetik veri; gerçek nedensellik veya ROI iddiası yok.
- Simülasyon, gerçek havalimanından daha basit ilişkiler içerebilir.
- Gerçek AODB/AIDX entegrasyonu, kimlik doğrulama, drift izleme, yeniden eğitim
  ve insan onayı yok.
- Açıklamalar ablation tabanlıdır; nedensel değildir.
- Model kartındaki sonuçlar, veri üretim seed'ine bağlıdır.

## Sonraki adımlar

1. Gerçek AODB/AIDX adapter'ından gelen olaylarla aynı feature sözleşmesini
   beslemek.
2. Drift sinyallerini kalıcı bir deposu ve uyarı kanalı olan üretim izleme
   hattına taşımak (Prometheus/alerting), periyodik yeniden kalibrasyon.
3. Gerçek maliyet oranı ve kapasite verisiyle politika eşiklerini yeniden
   türetmek (varsayılanlar demo varsayımıdır).
4. Belirsizlik aralıkları için conformal tahmin değerlendirmesi.
5. API'ye kimlik doğrulama, rate limit ve audit eklemek.
