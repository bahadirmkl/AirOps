/**
 * AeroOps · AODB/AIDX veri sözleşmesi (JSON projeksiyonu)
 *
 * Bu dosya, gerçek bir AODB entegrasyonunda paylaşılacak kayıtların
 * kanonik şemasını tanımlar. AIDX'in XML/XSD dünyası ile birebir değildir;
 * XML mesajları bu JSON modeline indirgenir (bkz. docs/aodb-integration.md).
 *
 * Zamanlar her yerde ISO 8601 / UTC'dir. Yerel saat yalnızca sunum katmanında
 * (Europe/Istanbul) üretilir; böylece DST ve saat dilimi karışıklığı önlenir.
 */

export const AODB_SCHEMA_VERSION = "1.0.0" as const;

export type IsoDateTime = string;

/** Turnaround adım kodları (A-CDM/AODB olay adları) */
export type MilestoneCode =
  | "ON_BLOCK"
  | "DEBOARDING"
  | "CLEANING"
  | "CATERING"
  | "BAGGAGE"
  | "FUELING"
  | "BOARDING"
  | "OFF_BLOCK";

/**
 * A-CDM milestone approach'ın 16 adımı. Havalimanına göre küçük farklar
 * olabilir; bu liste EUROCONTROL/ICAO uygulamalarında yaygın olan sıradır.
 * Ayrıntılı eşleme `reference.ts` içindeki `ACDM_MILESTONES` tablosunda.
 */
export type AcdmMilestoneCode =
  | "ATC_FPL_ACTIVATION"
  | "EOBT_MINUS_2H"
  | "OUTSTATION_TAKEOFF"
  | "LOCAL_RADAR_UPDATE"
  | "FINAL_APPROACH"
  | "LANDED"
  | "IN_BLOCK"
  | "AIRCRAFT_AT_GATE"
  | "TOBT_UPDATE"
  | "TSAT_ISSUED"
  | "BOARDING_START"
  | "AIRCRAFT_READY"
  | "STARTUP_REQUEST"
  | "STARTUP_APPROVED"
  | "OFF_BLOCK"
  | "TAKEOFF";

/** A-CDM hedefini kimin/neyin ürettiği */
export type AcdmTargetSource = "AO" | "GH" | "AODB" | "A-CDM";

/**
 * CTOT (ATFM slotu) durumu. `NOT_REGULATED` slot olmayan uçuşlar içindir;
 * `PENDING` slot var ama henüz risk/uyum değerlendirmesi yapılmamıştır.
 */
export type AcdmSlotStatus = "PENDING" | "OK" | "AT_RISK" | "MISSED" | "NOT_REGULATED";

/**
 * Bir turnaround'ın çıkış bacağına ait A-CDM hedefleri.
 *
 * - TOBT: hedef off-block; havayolu/yer hizmeti günceller.
 * - TSAT: ATC'nin hedef motor çalıştırma onayı; TOBT'den önce olamaz.
 * - CTOT: ATFM slotu; varsa TTOT genelde CTOT'a eşitlenir.
 * - TTOT: hedef teker kalkış zamanı.
 */
export interface AcdmTargets {
  tobt: IsoDateTime;
  tsat: IsoDateTime;
  ctot?: IsoDateTime;
  ttot: IsoDateTime;
  tobtSource: AcdmTargetSource;
  tsatSource: AcdmTargetSource;
  ctotSource?: AcdmTargetSource;
  /** TOBT kaç kez güncellendi; A-CDM'de güncelleme sayısı sınırlıdır */
  tobtUpdates: number;
  /** Planlanan taksi-out süresi (dakika); TSAT → TTOT hesabı için */
  taxiOutMin: number;
  slotStatus: AcdmSlotStatus;
  deicing: boolean;
  lastUpdated: IsoDateTime;
}

export type FlightDirection = "ARRIVAL" | "DEPARTURE";

export type FlightStatus =
  | "SCHEDULED"
  | "EXPECTED"
  | "ON_BLOCK"
  | "TURNAROUND"
  | "BOARDING"
  | "OFF_BLOCK"
  | "DEPARTED"
  | "CANCELLED";

/** Bir alanın hangi sistemden geldiğini izler (veri kalitesi/audit için) */
export type DataSource = "AODB" | "A-CDM" | "ADS-B" | "CV" | "MANUAL" | "MOCK";

export type AidxMessageType =
  "FlightSchedule" | "FlightStatus" | "StandAssignment" | "TurnaroundEvent" | "AcdmTarget";

export interface AirportPoint {
  /** IATA/ICAO havalimanı kodu, ör. IST veya FRA */
  code: string;
  /** Sunum için şehir adı; kanonik anahtar değildir */
  city: string;
}

export interface FlightDesignator {
  /** IATA taşıyıcı kodu, ör. TK */
  carrier: string;
  /** Uçuş numarası, ör. 1985 */
  number: string;
  /** Aynı numaralı ek seferler için sonek */
  suffix?: string;
}

export interface AircraftIdentity {
  /** ICAO tip kodu, ör. A21N, B77W */
  typeCode: string;
  /** İnsan okunur model, ör. A321neo */
  model: string;
  registration: string;
  /** ADS-B/MLAT tarafından biliniyorsa 24 bit ICAO adresi */
  icao24?: string;
}

export interface FlightLeg {
  /** Tek bir bacak için değişmez kimlik */
  legId: string;
  /** Havalimanı + gün + designator; AODB tarafındaki iş anahtarı */
  flightKey: string;
  airport: string;
  direction: FlightDirection;
  designator: FlightDesignator;
  /** Operasyonel çağrı adı, ör. THY1985 */
  callsign?: string;
  aircraft: AircraftIdentity;
  origin: AirportPoint;
  destination: AirportPoint;
  /** Bu bacağın planlanan zamanı (varışta on-block, kalkışta off-block) */
  scheduled: IsoDateTime;
  estimated?: IsoDateTime;
  actual?: IsoDateTime;
  status: FlightStatus;
  standId?: string;
  gate?: string;
  pax?: number;
  seats?: number;
  bags?: number;
  delayReason?: string | null;
  /**
   * ADS-B/MLAT gözlem zenginleştirmesi. Kaynak AODB değildir: yalnızca eşleşen
   * uçağın gözlemlenen kimliğini kaydeder; designator, stand ve plan alanlarını
   * ezmez (bkz. docs/aodb-integration.md §5.6).
   */
  live?: {
    /** 24 bit ICAO adresi (hex); eşleşmeyi sabit tutan anahtar */
    icao24: string;
    /** Gözlenen ICAO tip kodu, ör. B77L */
    typeCode?: string;
    /** Gözlenen tescil, ör. TC-JAA — AODB'nin `aircraft.registration` alanını değiştirmez */
    registration?: string;
    /** Gözlenen çağrı adı, ör. THY1985 */
    callsign?: string;
    /** Eşleşmenin gerekçesi: uçuş numarası mı, yalnızca havayolu kodu mu */
    matchedBy?: "flightNo" | "airline";
    /** Gözlemin kanonik kayda yazıldığı an (UTC ISO 8601) */
    lastSeen?: IsoDateTime;
  };
  source: DataSource;
  lastUpdated: IsoDateTime;
}

export interface TurnaroundMilestoneRecord {
  code: MilestoneCode;
  planned: IsoDateTime;
  actual?: IsoDateTime;
  source: DataSource;
  note?: string;
}

/**
 * Bir uçağın aynı standdaki dönüşü. Gerçek AODB'de gelen ve giden bacak
 * ayrı FlightLeg kayıtlarıdır; bu kayıt ikisini birbirine bağlar.
 */
export interface TurnaroundRecord {
  turnaroundId: string;
  airport: string;
  flightKey: string;
  standId: string;
  inboundLegId?: string;
  outboundLegId?: string;
  milestones: TurnaroundMilestoneRecord[];
  /** Çıkış bacağının A-CDM hedefleri; bazı turnarounds için henüz yoktur */
  acdm?: AcdmTargets;
  source: DataSource;
  lastUpdated: IsoDateTime;
}

export interface StandMaster {
  standId: string;
  pier: "A" | "B" | "C" | "D" | "R";
  gate: string;
  remote: boolean;
  wideBody: boolean;
  /** Apron yerleşimi (yerel metre/10 koordinatı) */
  position: { x: number; z: number; headingDeg: number };
}

export interface StandAssignment {
  assignmentId: string;
  flightKey: string;
  standId: string;
  gate: string;
  validFrom: IsoDateTime;
  validTo?: IsoDateTime;
  source: DataSource;
}

export interface FlightSchedulePayload {
  leg: FlightLeg;
}

export interface FlightStatusPayload {
  flightKey: string;
  status: FlightStatus;
  estimated?: IsoDateTime;
  actual?: IsoDateTime;
}

export interface StandAssignmentPayload {
  assignment: StandAssignment;
}

export interface TurnaroundEventPayload {
  turnaroundId: string;
  flightKey: string;
  milestone: TurnaroundMilestoneRecord;
}

export interface AcdmTargetPayload {
  turnaroundId: string;
  flightKey: string;
  targets: AcdmTargets;
}

export type AidxPayload =
  | FlightSchedulePayload
  | FlightStatusPayload
  | StandAssignmentPayload
  | TurnaroundEventPayload
  | AcdmTargetPayload;

/** Mesaj tipi → payload eşlemesi; discriminated union'ı üretmek için kullanılır. */
export interface AidxPayloadByType {
  FlightSchedule: FlightSchedulePayload;
  FlightStatus: FlightStatusPayload;
  StandAssignment: StandAssignmentPayload;
  TurnaroundEvent: TurnaroundEventPayload;
  AcdmTarget: AcdmTargetPayload;
}

export interface AidxEnvelopeBase {
  messageId: string;
  schemaVersion: typeof AODB_SCHEMA_VERSION;
  occurredAt: IsoDateTime;
  airport: string;
  source: {
    system: DataSource;
    /** Üretici sistem/tenant kimliği, ör. aodb-prod-1 */
    systemId: string;
  };
}

/**
 * AIDX zarfı. `messageId` idempotency anahtarıdır; aynı mesaj iki kez
 * işlendiğinde ikinci kez uygulanmamalıdır. `occurredAt` olayın oluştuğu,
 * `schemaVersion` ise sözleşmenin sürümüdür.
 *
 * Zarf, `type` ile `payload`'ı birbirine bağlayan bir discriminated union'dır:
 * `type: "FlightSchedule"` ise `payload` yalnızca `FlightSchedulePayload` olabilir.
 */
export type AidxEnvelope<T extends AidxMessageType = AidxMessageType> = {
  [K in T]: AidxEnvelopeBase & {
    type: K;
    payload: AidxPayloadByType[K];
  };
}[T];

export interface AodbSnapshot {
  schemaVersion: typeof AODB_SCHEMA_VERSION;
  airport: string;
  generatedAt: IsoDateTime;
  stands: StandMaster[];
  legs: FlightLeg[];
  turnarounds: TurnaroundRecord[];
  assignments: StandAssignment[];
  /** Son açılışta üretilen örnek mesaj kuyruğu (mock için) */
  messages: AidxEnvelope[];
}
