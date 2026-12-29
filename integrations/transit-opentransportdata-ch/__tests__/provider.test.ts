import { captureTransitLegStops, refreshTransitCaptures } from "@openmapx/core/navigation";
import { nth } from "@openmapx/integration-framework/testing";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { contributorsForField } from "@openmapx/mobility-core/contributors";
import { inStopAlertWindow } from "@openmapx/mobility-core/transit-alerts";
import { encodeGtfsRtFeed } from "@openmapx/mobility-formats";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  allowQuota,
  encodeSwissTripUpdates,
  memoryCache,
  type SwissTripUpdateFixture,
  testHttp,
} from "./helpers.js";

const GO_REALTIME_URL =
  "https://data.opentransportdata.swiss/dataset/27aba9bd-59ed-4d7c-bc71-a3813d1d1799/resource/83b8b8d0-e345-453b-857e-1192d48c4c64/download/go-realtime.csv";
const GO_SIRI_SX_URL =
  "https://data.opentransportdata.swiss/dataset/b3ac097b-ff72-4a1f-9d69-76e72962d769/resource/a8312f3a-18a6-4e92-9906-bbb623a24369/download/go-siri-sx.csv";
const OCCUPANCY_FORECAST_JSON_PERMALINK =
  "https://data.opentransportdata.swiss/en/dataset/occupancy-forecast-json-dataset/permalink";
const OJP_ENDPOINT = "https://api.opentransportdata.swiss/ojp20";
const OJP_FARE_ENDPOINT = "https://api.opentransportdata.swiss/ojpfare";
const GTFS_SA_ENDPOINT = "https://api.opentransportdata.swiss/la/gtfs-sa";
const GTFS_RT_ENDPOINT = "https://api.opentransportdata.swiss/la/gtfs-rt";
const SIRI_SX_ENDPOINT = "https://api.opentransportdata.swiss/la/siri-sx";
const SIRI_SX_UNPLANNED_ENDPOINT = "https://api.opentransportdata.swiss/la/siri-sx-unplanned";
const FORMATION_ENDPOINT = "https://api.opentransportdata.swiss/formation";

const SERVICE_POINTS_CSV = [
  "sloid;number;designationOfficial;designationLong;meansOfTransport;categories;businessOrganisation;businessOrganisationDescriptionDe;businessOrganisationAbbreviationDe;wgs84East;wgs84North;localityName;municipalityName;stopPointType;isoCountryCode;uicCountryCode;cantonName",
  "ch:1:sloid:7000;8507000;Bern;Bern;TRAIN,BUS;rail,bus;ch:1:sboid:100001;Swiss Federal Railways SBB;SBB;7.439136;46.948891;Bern;Bern;STATION;CH;85;Bern",
  "ch:1:sloid:7050;8507050;Münsingen;Münsingen;TRAIN;rail;ch:1:sboid:100001;Swiss Federal Railways SBB;SBB;7.561356;46.873069;Münsingen;Münsingen;STATION;CH;85;Bern",
].join("\n");

const TRAFFIC_POINTS_CSV = [
  "sloid;parentSloidServicePoint;parentSloid;designation;designationOfficial;trafficPointElementType;wgs84East;wgs84North",
  "ch:1:sloid:7000:5:10;ch:1:sloid:7000;ch:1:sloid:7000:5;10;Bern;BOARDING_PLATFORM;7.4393;46.9490",
  "ch:1:sloid:7000:5:11;ch:1:sloid:7000;ch:1:sloid:7000:5;11;Bern;BOARDING_PLATFORM;7.4394;46.9491",
].join("\n");

const STOP_POINT_CSV = [
  "sloid;number;alternativeTransport;assistanceAvailability;audioTicketMachine;dynamicAudioSystem;dynamicOpticSystem;interoperable;ticketMachine;url;visualInfo;wheelchairTicketMachine",
  "ch:1:sloid:7000;8507000;;AVAILABLE;YES;YES;YES;YES;YES;https://station.example;YES;YES",
].join("\n");

const PLATFORM_CSV = [
  "sloid;levelAccessWheelchair;dynamicAudio;dynamicVisual;contrastingAreas;tactileSystems;vehicleAccess",
  "ch:1:sloid:7000:5:10;PLATFORM_ACCESS_WITHOUT_ASSISTANCE;YES;YES;YES;YES;PLATFORM_ACCESS_WITH_ASSISTANCE",
  "ch:1:sloid:7000:5:11;PLATFORM_ACCESS_WITH_ASSISTANCE;NO;YES;NO;NO;PLATFORM_ACCESS_WITH_ASSISTANCE",
].join("\n");

const REFERENCE_POINT_CSV = [
  "sloid;parentSloidServicePoint;designation;mainReferencePoint;referencePointType",
  "ch:1:sloid:7000:entrance;ch:1:sloid:7000;Main entrance;true;MAIN_STATION_ENTRANCE",
].join("\n");

const CONTACT_POINT_CSV = [
  "sloid;parentSloidServicePoint;type;designation;inductionLoop",
  "ch:1:sloid:7000:info;ch:1:sloid:7000;INFORMATION_DESK;Info desk;YES",
].join("\n");

const TOILET_CSV = [
  "sloid;parentSloidServicePoint;designation;wheelchairToilet",
  "ch:1:sloid:7000:toilet;ch:1:sloid:7000;Toilet;YES",
].join("\n");

const PARKING_LOT_CSV = [
  "sloid;parentSloidServicePoint;designation;additionalInformation",
  "ch:1:sloid:7000:parking;ch:1:sloid:7000;Park+Rail;22 / 1 Parkplätze",
].join("\n");

const RELATION_CSV = [
  "elementSloid;parentSloidServicePoint;stepFreeAccess",
  "ch:1:sloid:7000:parking;ch:1:sloid:7000;YES",
].join("\n");

const GO_REALTIME_CSV = [
  "sboid;descriptionEn;abbreviationEn;vdvBetreiberId;source;etAUS;ptREFAUS;complete;comment",
  "ch:1:sboid:100001;Swiss Federal Railways SBB;SBB;85:11:00;realtime;;;true;",
].join("\n");

const GO_SIRI_SX_CSV = [
  "sboid;descriptionEn;abbreviationEn;participantRef;sboidOwnerRef;vdvBetreiberId;comment",
  "ch:1:sboid:100001;Swiss Federal Railways SBB;SBB;SBBP;ch:1:sboid:100001;85:11:00;",
].join("\n");

const LOCATION_RESPONSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OJP xmlns="http://www.vdv.de/ojp" xmlns:siri="http://www.siri.org.uk/siri" version="2.0">
  <OJPResponse>
    <siri:ServiceDelivery>
      <OJPLocationInformationDelivery>
        <PlaceResult>
          <Complete>true</Complete>
          <Place>
            <StopPlace>
              <StopPlaceRef>8507000</StopPlaceRef>
              <StopPlaceName><Text>Bern</Text></StopPlaceName>
              <TopographicPlaceRef>23000001:1</TopographicPlaceRef>
            </StopPlace>
            <Name><Text>Bern</Text></Name>
            <GeoPosition>
              <siri:Longitude>7.439136</siri:Longitude>
              <siri:Latitude>46.948891</siri:Latitude>
            </GeoPosition>
            <Mode><PtMode>rail</PtMode></Mode>
            <Mode><PtMode>bus</PtMode></Mode>
          </Place>
        </PlaceResult>
      </OJPLocationInformationDelivery>
    </siri:ServiceDelivery>
  </OJPResponse>
</OJP>`;

const STOP_EVENT_RESPONSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OJP xmlns="http://www.vdv.de/ojp" xmlns:siri="http://www.siri.org.uk/siri" version="2.0">
  <OJPResponse>
    <siri:ServiceDelivery>
      <OJPStopEventDelivery>
        <StopEventResult>
          <StopEvent>
            <ThisCall>
              <CallAtStop>
                <siri:StopPointRef>ch:1:sloid:7000:5:10</siri:StopPointRef>
                <StopPointName><Text>Bern</Text></StopPointName>
                <PlannedQuay>10</PlannedQuay>
                <EstimatedQuay>10</EstimatedQuay>
                <Order>1</Order>
                <ServiceDeparture>
                  <TimetabledTime>2025-02-03T14:47:00Z</TimetabledTime>
                  <EstimatedTime>2025-02-03T14:48:00Z</EstimatedTime>
                  <Occupancy>standingAvailable</Occupancy>
                </ServiceDeparture>
              </CallAtStop>
            </ThisCall>
            <OnwardCall>
              <CallAtStop>
                <siri:StopPointRef>ch:1:sloid:7050:0:1</siri:StopPointRef>
                <StopPointName><Text>Münsingen</Text></StopPointName>
                <Order>2</Order>
                <ServiceArrival>
                  <TimetabledTime>2025-02-03T15:00:00Z</TimetabledTime>
                </ServiceArrival>
                <ServiceDeparture>
                  <TimetabledTime>2025-02-03T15:01:00Z</TimetabledTime>
                </ServiceDeparture>
              </CallAtStop>
            </OnwardCall>
            <OnwardCall>
              <CallAtStop>
                <siri:StopPointRef>ch:1:sloid:7100:3:4</siri:StopPointRef>
                <StopPointName><Text>Thun</Text></StopPointName>
                <PlannedQuay>3</PlannedQuay>
                <EstimatedQuay>3</EstimatedQuay>
                <Order>3</Order>
                <ServiceArrival>
                  <TimetabledTime>2025-02-03T15:15:00Z</TimetabledTime>
                  <EstimatedTime>2025-02-03T15:16:00Z</EstimatedTime>
                </ServiceArrival>
              </CallAtStop>
            </OnwardCall>
            <Service>
              <OperatingDayRef>2025-02-03</OperatingDayRef>
              <JourneyRef>ojp-92-12-_-j25-1-419-TA</JourneyRef>
              <siri:LineRef>ojp:91006:H</siri:LineRef>
              <OperatorRef>SBB</OperatorRef>
              <Mode><PtMode>rail</PtMode></Mode>
              <PublishedServiceName><Text>IC6</Text></PublishedServiceName>
              <DestinationText><Text>Thun</Text></DestinationText>
              <Occupancy>standingAvailable</Occupancy>
            </Service>
          </StopEvent>
        </StopEventResult>
      </OJPStopEventDelivery>
    </siri:ServiceDelivery>
  </OJPResponse>
</OJP>`;

const STOP_EVENT_RESPONSE_NO_OCCUPANCY_XML = STOP_EVENT_RESPONSE_XML.replace(
  "<Occupancy>standingAvailable</Occupancy>",
  "",
).replace("<Occupancy>standingAvailable</Occupancy>", "");

const TRIP_RESPONSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OJP xmlns="http://www.vdv.de/ojp" xmlns:siri="http://www.siri.org.uk/siri" version="2.0">
  <OJPResponse>
    <siri:ServiceDelivery>
      <OJPTripDelivery>
        <TripResponseContext>
          <Places>
            <Place>
              <StopPoint>
                <siri:StopPointRef>ch:1:sloid:7000:5:10</siri:StopPointRef>
                <StopPointName><Text>Bern</Text></StopPointName>
                <ParentRef>8507000</ParentRef>
              </StopPoint>
              <Name><Text>Bern</Text></Name>
              <GeoPosition><siri:Longitude>7.4393</siri:Longitude><siri:Latitude>46.9490</siri:Latitude></GeoPosition>
            </Place>
            <Place>
              <StopPoint>
                <siri:StopPointRef>ch:1:sloid:7100:3:4</siri:StopPointRef>
                <StopPointName><Text>Thun</Text></StopPointName>
                <ParentRef>8507100</ParentRef>
              </StopPoint>
              <Name><Text>Thun</Text></Name>
              <GeoPosition><siri:Longitude>7.6290</siri:Longitude><siri:Latitude>46.7580</siri:Latitude></GeoPosition>
            </Place>
          </Places>
        </TripResponseContext>
        <TripResult>
          <Trip>
            <Id>trip-1</Id>
            <Distance>31250</Distance>
            <Duration>PT31M</Duration>
            <StartTime>2025-02-03T14:45:00Z</StartTime>
            <EndTime>2025-02-03T15:16:00Z</EndTime>
            <Leg>
              <Id>1</Id>
              <Duration>PT3M</Duration>
              <ContinuousLeg>
                <LegStart>
                  <GeoPosition><siri:Longitude>7.4380</siri:Longitude><siri:Latitude>46.9480</siri:Latitude></GeoPosition>
                  <Name><Text>Origin</Text></Name>
                </LegStart>
                <LegEnd>
                  <siri:StopPointRef>ch:1:sloid:7000:5:10</siri:StopPointRef>
                  <Name><Text>Bern</Text></Name>
                </LegEnd>
                <LegProjection>
                  <Position><siri:Longitude>7.4380</siri:Longitude><siri:Latitude>46.9480</siri:Latitude></Position>
                  <Position><siri:Longitude>7.4393</siri:Longitude><siri:Latitude>46.9490</siri:Latitude></Position>
                </LegProjection>
                <Service><PersonalMode>foot</PersonalMode></Service>
                <Duration>PT3M</Duration>
                <Length>250</Length>
              </ContinuousLeg>
            </Leg>
            <Leg>
              <Id>2</Id>
              <Duration>PT28M</Duration>
              <TimedLeg>
                <LegBoard>
                  <siri:StopPointRef>ch:1:sloid:7000:5:10</siri:StopPointRef>
                  <StopPointName><Text>Bern</Text></StopPointName>
                  <NameSuffix>Gleis 10</NameSuffix>
                  <ServiceDeparture>
                    <TimetabledTime>2025-02-03T14:47:00Z</TimetabledTime>
                    <EstimatedTime>2025-02-03T14:48:00Z</EstimatedTime>
                    <Occupancy>fewSeatsAvailable</Occupancy>
                    <DatedTrainNumberRefGroup>
                      <DatedTrainNumberRef>IC6-419</DatedTrainNumberRef>
                      <OperatorRef>SBB</OperatorRef>
                      <OperatingDayRef>2025-02-03</OperatingDayRef>
                    </DatedTrainNumberRefGroup>
                  </ServiceDeparture>
                  <Order>1</Order>
                </LegBoard>
                <LegIntermediate>
                  <siri:StopPointRef>ch:1:sloid:7050:0:1</siri:StopPointRef>
                  <StopPointName><Text>Münsingen</Text></StopPointName>
                </LegIntermediate>
                <LegAlight>
                  <siri:StopPointRef>ch:1:sloid:7100:3:4</siri:StopPointRef>
                  <StopPointName><Text>Thun</Text></StopPointName>
                  <NameSuffix>Gleis 3</NameSuffix>
                  <ServiceArrival>
                    <TimetabledTime>2025-02-03T15:15:00Z</TimetabledTime>
                    <EstimatedTime>2025-02-03T15:16:00Z</EstimatedTime>
                  </ServiceArrival>
                  <Order>5</Order>
                </LegAlight>
                <LegProjection>
                  <Position><siri:Longitude>7.4393</siri:Longitude><siri:Latitude>46.9490</siri:Latitude></Position>
                  <Position><siri:Longitude>7.5000</siri:Longitude><siri:Latitude>46.8500</siri:Latitude></Position>
                  <Position><siri:Longitude>7.6290</siri:Longitude><siri:Latitude>46.7580</siri:Latitude></Position>
                </LegProjection>
                <Service>
                  <OperatingDayRef>2025-02-03</OperatingDayRef>
                  <JourneyRef>ojp-92-12-_-j25-1-419-TA</JourneyRef>
                  <siri:LineRef>ojp:91006:H</siri:LineRef>
                  <OperatorRef>SBB</OperatorRef>
                  <VehicleRef>TRAIN:1</VehicleRef>
                  <Mode><PtMode>rail</PtMode></Mode>
                  <PublishedServiceName><Text>IC6</Text></PublishedServiceName>
                  <DestinationText><Text>Thun</Text></DestinationText>
                  <Occupancy>standingAvailable</Occupancy>
                  <Attribute><UserText><Text>Bike spaces limited</Text></UserText></Attribute>
                  <DatedTrainNumberRefGroup>
                    <DatedTrainNumberRef>IC6-419</DatedTrainNumberRef>
                    <OperatorRef>SBB</OperatorRef>
                    <OperatingDayRef>2025-02-03</OperatingDayRef>
                  </DatedTrainNumberRefGroup>
                </Service>
              </TimedLeg>
            </Leg>
          </Trip>
        </TripResult>
      </OJPTripDelivery>
    </siri:ServiceDelivery>
  </OJPResponse>
</OJP>`;

const TRIP_INFO_RESPONSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OJP xmlns="http://www.vdv.de/ojp" xmlns:siri="http://www.siri.org.uk/siri" version="2.0">
  <OJPResponse>
    <siri:ServiceDelivery>
      <OJPTripInfoDelivery>
        <TripInfoResult>
          <Position><siri:Longitude>7.5000</siri:Longitude><siri:Latitude>46.8500</siri:Latitude></Position>
          <PreviousCall>
            <CallAtStop>
              <siri:StopPointRef>ch:1:sloid:7000:5:10</siri:StopPointRef>
              <StopPointName><Text>Bern</Text></StopPointName>
              <ServiceDeparture>
                <TimetabledTime>2025-02-03T14:47:00Z</TimetabledTime>
                <EstimatedTime>2025-02-03T14:48:00Z</EstimatedTime>
              </ServiceDeparture>
            </CallAtStop>
          </PreviousCall>
          <OnwardCall>
            <CallAtStop>
              <siri:StopPointRef>ch:1:sloid:7050:0:1</siri:StopPointRef>
              <StopPointName><Text>Münsingen</Text></StopPointName>
              <ServiceArrival>
                <TimetabledTime>2025-02-03T15:00:00Z</TimetabledTime>
              </ServiceArrival>
              <ServiceDeparture>
                <TimetabledTime>2025-02-03T15:01:00Z</TimetabledTime>
              </ServiceDeparture>
            </CallAtStop>
          </OnwardCall>
          <OnwardCall>
            <CallAtStop>
              <siri:StopPointRef>ch:1:sloid:7100:3:4</siri:StopPointRef>
              <StopPointName><Text>Thun</Text></StopPointName>
              <ServiceArrival>
                <TimetabledTime>2025-02-03T15:15:00Z</TimetabledTime>
                <EstimatedTime>2025-02-03T15:16:00Z</EstimatedTime>
              </ServiceArrival>
            </CallAtStop>
          </OnwardCall>
          <Service>
            <OperatingDayRef>2025-02-03</OperatingDayRef>
            <JourneyRef>ojp-92-12-_-j25-1-419-TA</JourneyRef>
            <siri:LineRef>ojp:91006:H</siri:LineRef>
            <OperatorRef>SBB</OperatorRef>
            <PublishedServiceName><Text>IC6</Text></PublishedServiceName>
            <DestinationText><Text>Thun</Text></DestinationText>
            <Occupancy>standingAvailable</Occupancy>
            <Attribute><UserText><Text>Bike spaces limited</Text></UserText></Attribute>
            <DatedTrainNumberRefGroup>
              <DatedTrainNumberRef>IC6-419</DatedTrainNumberRef>
              <OperatorRef>SBB</OperatorRef>
              <OperatingDayRef>2025-02-03</OperatingDayRef>
            </DatedTrainNumberRefGroup>
          </Service>
          <JourneyTrack>
            <TrackSection>
              <TrackSectionStart><siri:StopPointRef>8507000</siri:StopPointRef></TrackSectionStart>
              <TrackSectionEnd><siri:StopPointRef>8507100</siri:StopPointRef></TrackSectionEnd>
              <LinkProjection>
                <Position><siri:Longitude>7.4393</siri:Longitude><siri:Latitude>46.9490</siri:Latitude></Position>
                <Position><siri:Longitude>7.5000</siri:Longitude><siri:Latitude>46.8500</siri:Latitude></Position>
                <Position><siri:Longitude>7.6290</siri:Longitude><siri:Latitude>46.7580</siri:Latitude></Position>
              </LinkProjection>
              <Duration>PT28M</Duration>
            </TrackSection>
          </JourneyTrack>
        </TripInfoResult>
      </OJPTripInfoDelivery>
    </siri:ServiceDelivery>
  </OJPResponse>
</OJP>`;

const FARE_RESPONSE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OJPFareDelivery xmlns="http://www.vdv.de/ojp">
  <FareResult>
    <ResultId>fare-1</ResultId>
    <TripFareResult>
      <FromTripLegIdRef>2</FromTripLegIdRef>
      <ToTripLegIdRef>2</ToTripLegIdRef>
      <FareProduct>
        <FareProductId>fp-1</FareProductId>
        <FareProductName>Point-to-point ticket</FareProductName>
        <FareAuthorityRef>NOVA</FareAuthorityRef>
        <FareAuthorityText>NOVA</FareAuthorityText>
        <Price>24.00</Price>
        <NetPrice>22.28</NetPrice>
        <Currency>CHF</Currency>
        <TravelClass>second</TravelClass>
      </FareProduct>
    </TripFareResult>
    <TripFareResult>
      <FromTripLegIdRef>2</FromTripLegIdRef>
      <ToTripLegIdRef>2</ToTripLegIdRef>
      <FareProduct>
        <FareProductId>fp-2</FareProductId>
        <FareProductName>Point-to-point ticket</FareProductName>
        <FareAuthorityRef>NOVA</FareAuthorityRef>
        <FareAuthorityText>NOVA</FareAuthorityText>
        <Price>42.00</Price>
        <Currency>CHF</Currency>
        <TravelClass>first</TravelClass>
      </FareProduct>
    </TripFareResult>
  </FareResult>
</OJPFareDelivery>`;

const SIRI_SX_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Siri xmlns="http://www.siri.org.uk/siri">
  <ServiceDelivery>
    <SituationExchangeDelivery>
      <Situations>
        <PtSituationElement>
          <SituationNumber>sx-1</SituationNumber>
          <Summary><en>Track closure</en></Summary>
          <Description><en>Use platform 9 instead.</en></Description>
          <PublicationWindows>
            <PublicationWindow>
              <StartTime>2025-01-03T14:00:00Z</StartTime>
              <EndTime>2025-02-04T18:00:00Z</EndTime>
            </PublicationWindow>
          </PublicationWindows>
          <ValidityPeriods>
            <ValidityPeriod>
              <StartTime>2025-02-03T14:00:00Z</StartTime>
              <EndTime>2025-02-03T18:00:00Z</EndTime>
            </ValidityPeriod>
          </ValidityPeriods>
          <Consequences>
            <Consequence>
              <Effect>stopMoved</Effect>
              <Severity>severe</Severity>
              <Advice><en>Use platform 9 instead.</en></Advice>
            </Consequence>
          </Consequences>
          <Affects>
            <Networks>
              <AffectedNetwork>
                <AffectedLine>
                  <LineRef>IC6</LineRef>
                </AffectedLine>
              </AffectedNetwork>
            </Networks>
            <Operators>
              <AffectedOperator>
                <OperatorRef>SBB</OperatorRef>
              </AffectedOperator>
            </Operators>
            <StopPoints>
              <AffectedStopPoint>
                <StopPointRef>8507000</StopPointRef>
              </AffectedStopPoint>
            </StopPoints>
          </Affects>
        </PtSituationElement>
        <PtSituationElement>
          <SituationNumber>sx-2</SituationNumber>
          <Summary><en>Lift unavailable</en></Summary>
          <PublicationWindow>
            <StartTime>2025-01-03T14:00:00Z</StartTime>
            <EndTime>2025-01-04T18:00:00Z</EndTime>
          </PublicationWindow>
          <Affects>
            <StopPoints>
              <AffectedStopPoint><StopPointRef>8507000</StopPointRef></AffectedStopPoint>
            </StopPoints>
          </Affects>
        </PtSituationElement>
      </Situations>
    </SituationExchangeDelivery>
  </ServiceDelivery>
</Siri>`;

const FORMATION_RESPONSE = {
  lastUpdate: "2025-02-03T14:40:00Z",
  journeyMetaInformation: {
    operationDate: "2025-02-03",
  },
  trainMetaInformation: {
    trainNumber: "419",
  },
  formationsAtScheduledStops: [
    {
      formationShort: {
        formationShortString: "A-B",
      },
      scheduledStop: {
        stopPoint: {
          designationOfficial: "Bern",
          uic: "8507000",
        },
        stopTime: "2025-02-03T14:47:00Z",
        track: "10",
      },
    },
  ],
  formations: [
    {
      metaInformation: {
        length: 400,
        numberSeats: 520,
        numberVehicles: 2,
      },
      formationVehicles: [
        {
          vehicleMetaInformation: {
            id: "veh-1",
            length: 200,
            order: 1,
            vehicleNumber: "5001",
            vehicleTypeAbbreviation: "IC2000",
            vehicleTypeDesignation: "Coach",
          },
          vehicleProperties: {
            climated: true,
            lowFloor: false,
            numberBicycleHooks: 4,
            numberFirstClassSeats: 80,
            numberSecondClassSeats: 180,
            numberWheelchairPlaces: 2,
            toilet: true,
          },
          formationVehicleStops: [
            {
              sector: "A",
            },
          ],
        },
      ],
    },
  ],
};

const OCCUPANCY_FORECAST_JSON = {
  operatorRef: "11",
  opDate: "2025-02-03",
  lastUpdated: "2025-02-01T10:00:00+01:00",
  timeToLive: 86400,
  version: "0.9",
  trains: [
    {
      trainNumber: "419",
      journeyRef: "ojp-92-12-_-j25-1-419-TA",
      lineRef: "ojp:91006:H",
      sections: [
        {
          departureDayShift: 0,
          departureStationId: "8507000",
          departureStationName: "Bern",
          departureTime: "15:47:00",
          destinationStationId: "8507100",
          destinationStationName: "Thun",
          expectedDepartureOccupancies: [
            {
              fareClass: "secondClass",
              occupancyLevel: "fewSeatsAvailable",
            },
          ],
        },
      ],
    },
  ],
};

let fetchMock: Mock<(input: string | URL, init?: RequestInit) => Promise<Response>>;

/** Bodies of the requests sent to `endpoint` whose OJP request element is `requestElement`. */
function ojpBodies(requestElement: string, endpoint = OJP_ENDPOINT): string[] {
  return fetchMock.mock.calls
    .filter(([input]) => String(input) === endpoint)
    .map(([, init]) => (init as RequestInit | undefined)?.body)
    .filter((body): body is string => typeof body === "string")
    .filter((body) => body.includes(`<${requestElement}>`));
}

/** Inner XML of the first `<element>` in `xml`. */
function xmlSection(xml: string, element: string): string | undefined {
  return xml.match(new RegExp(`<${element}>([\\s\\S]*?)</${element}>`))?.[1];
}

/** Text of the first leaf `<element>` in `xml`. */
function xmlText(xml: string | undefined, element: string): string | undefined {
  return xml?.match(new RegExp(`<${element}>([^<]*)</${element}>`))?.[1];
}

const masterDataUrl = (dataset: string, file = dataset) =>
  `https://data.opentransportdata.swiss/dataset/${dataset}-v2/resource_permalink/actual-date-${file}.csv`;
const MASTER_DATA: Record<string, string> = {
  [masterDataUrl("service-point", "swiss-service-point")]: SERVICE_POINTS_CSV,
  [masterDataUrl("traffic-point", "world-traffic-point")]: TRAFFIC_POINTS_CSV,
  [masterDataUrl("stop-point")]: STOP_POINT_CSV,
  [masterDataUrl("platform")]: PLATFORM_CSV,
  [masterDataUrl("reference-point")]: REFERENCE_POINT_CSV,
  [masterDataUrl("contact-point")]: CONTACT_POINT_CSV,
  [masterDataUrl("toilet")]: TOILET_CSV,
  [masterDataUrl("parking-lot")]: PARKING_LOT_CSV,
  [masterDataUrl("relation")]: RELATION_CSV,
};

beforeEach(() => {
  fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const masterData = MASTER_DATA[url];
    if (masterData !== undefined) return new Response(masterData, { status: 200 });
    if (url === GO_REALTIME_URL) return new Response(GO_REALTIME_CSV, { status: 200 });
    if (url === GO_SIRI_SX_URL) return new Response(GO_SIRI_SX_CSV, { status: 200 });
    if (url === OCCUPANCY_FORECAST_JSON_PERMALINK) {
      return new Response(
        zipSync({
          "2025-02-03/operator-11.json": strToU8(JSON.stringify(OCCUPANCY_FORECAST_JSON)),
        }),
        { status: 200 },
      );
    }
    if (url === OJP_ENDPOINT) {
      const body = String(init?.body ?? "");
      if (body.includes("OJPLocationInformationRequest")) {
        return new Response(LOCATION_RESPONSE_XML, { status: 200 });
      }
      if (body.includes("OJPStopEventRequest")) {
        return new Response(STOP_EVENT_RESPONSE_XML, { status: 200 });
      }
      if (body.includes("OJPTripRequest")) {
        return new Response(TRIP_RESPONSE_XML, { status: 200 });
      }
      if (body.includes("OJPTripInfoRequest")) {
        return new Response(TRIP_INFO_RESPONSE_XML, { status: 200 });
      }
    }
    if (url === OJP_FARE_ENDPOINT) {
      const body = String(init?.body ?? "");
      if (body.includes("OJPFareRequest") && body.includes("TripFareRequest")) {
        return new Response(FARE_RESPONSE_XML, { status: 200 });
      }
    }
    if (url === GTFS_SA_ENDPOINT) {
      const bytes = encodeGtfsRtFeed({
        header: { gtfsRealtimeVersion: "2.0", timestamp: 1_739_846_400 },
        entity: [
          {
            id: "alert-1",
            alert: {
              activePeriod: [{ start: 1_739_846_400 }],
              descriptionText: {
                translation: [{ text: "Lift outage at Bern station" }],
              },
              headerText: {
                translation: [{ text: "Accessibility disruption" }],
              },
              informedEntity: [{ stopId: "ch:1:sloid:7000" }],
              severityLevel: 3,
            },
          },
        ],
      });
      return new Response(new Uint8Array(bytes), { status: 200 });
    }
    if (url === GTFS_RT_ENDPOINT) {
      return new Response(
        encodeSwissTripUpdates([
          {
            originalTripId: "ojp-92-12-_-j25-1-419-TA",
            startDate: "20250203",
            stops: [
              {
                stopId: "ch:1:sloid:7000:5:10",
                stopSequence: 1,
                delaySeconds: 120,
                skipped: true,
              },
            ],
          },
        ]),
        { status: 200 },
      );
    }
    if (url === SIRI_SX_ENDPOINT || url === SIRI_SX_UNPLANNED_ENDPOINT) {
      return new Response(SIRI_SX_XML, { status: 200 });
    }
    if (
      url ===
      `${FORMATION_ENDPOINT}/v2/formations_full?evu=SBBP&operationDate=2025-02-03&trainNumber=419`
    ) {
      return Response.json(FORMATION_RESPONSE);
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((item) => item.dispose()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const disposables: Array<{ dispose(): Promise<void> }> = [];
async function loadProvider(
  overrides: Readonly<Record<string, readonly Attribution[]>> = {},
  options: {
    isSourceAllowed?: (sourceId: string) => Promise<boolean>;
    cache?: ReturnType<typeof memoryCache>;
    config?: { requestLanguage?: string };
  } = {},
) {
  const { isSourceAllowed } = options;
  const { createOpenTransportDataChProvider } = await import("../provider.js");
  const { createSwissTransitClient } = await import("../client.js");
  const { createSwissDatasets } = await import("../datasets.js");
  const config = {
    apiKey: "test-key",
    formationEndpoint: FORMATION_ENDPOINT,
    gtfsRtEndpoint: GTFS_RT_ENDPOINT,
    gtfsSaEndpoint: GTFS_SA_ENDPOINT,
    ojpEndpoint: OJP_ENDPOINT,
    ojpFareEndpoint: OJP_FARE_ENDPOINT,
    requestLanguage: "de",
    requestorRef: "OpenMapX-Tests",
    siriSxEndpoint: SIRI_SX_ENDPOINT,
    siriSxUnplannedEndpoint: SIRI_SX_UNPLANNED_ENDPOINT,
    ...options.config,
  };
  const contributors = {
    ...Object.fromEntries(
      [
        "ojp",
        "master-data",
        "gtfs-rt",
        "gtfs-sa",
        "siri-sx",
        "ojp-fare",
        "formation",
        "occupancy-forecast",
        "ojp-geometry-osm",
        "go-realtime",
        "go-siri-sx",
      ].map((id) => [
        `opentransportdata-ch-${id}`,
        [{ sourceId: `opentransportdata-ch-${id}`, name: id }],
      ]),
    ),
    ...overrides,
  };
  const http = testHttp();
  const cacheHandle = options.cache ?? memoryCache();
  const cache = cacheHandle.cache;
  const client = createSwissTransitClient({
    config,
    contributors,
    cache,
    http,
    upstreamRuntime: allowQuota(),
    isSourceAllowed,
  });
  const datasets = createSwissDatasets({ http, cache, contributors, isSourceAllowed });
  const provider = createOpenTransportDataChProvider({
    client,
    datasets,
    cache,
    contributors,
    isSourceAllowed,
  });
  disposables.push(provider, client, datasets);
  return { ...provider, testDatasets: datasets, testCache: cacheHandle };
}

describe("transit-opentransportdata-ch provider", () => {
  it("maps OJP stop search results and preserves DIDOK and SLOID ids", async () => {
    const provider = await loadProvider();

    const stops = await provider.searchByName("Bern", 5);

    expect(stops).toEqual([
      expect.objectContaining({
        id: "otdch:8507000",
        codes: [
          { namespace: "uic", value: "8507000" },
          { namespace: "ifopt", value: "ch:1:sloid:7000" },
        ],
        ids: {
          didok: "8507000",
          otdch: "8507000",
          sloid: "ch:1:sloid:7000",
        },
        lat: 46.948891,
        lng: 7.439136,
        modes: ["rail", "bus"],
        name: "Bern",
        primaryScheme: "didok",
        provider: "otdch",
      }),
    ]);

    const [locationRequest] = ojpBodies("OJPLocationInformationRequest");
    expect(xmlText(xmlSection(locationRequest ?? "", "InitialInput"), "Name")).toBe("Bern");
    // The provider over-fetches three times the limit so deduplication can still fill it.
    expect(xmlText(xmlSection(locationRequest ?? "", "Restrictions"), "NumberOfResults")).toBe(
      "15",
    );
  });

  it("applies Swiss GTFS-RT stop-board overlays and business-organisation metadata", async () => {
    const provider = await loadProvider();

    const departures = await provider.getDepartures("otdch:8507000", 30);

    expect(departures).toEqual([
      expect.objectContaining({
        canceled: true,
        delaySeconds: 60,
        headsign: "Thun",
        serviceInfo: expect.objectContaining({
          canceled: true,
          operatorAbbreviation: "SBB",
          operatorName: "Swiss Federal Railways SBB",
          operatorOrganisationNumber: "11",
          operatorParticipantRef: "SBBP",
        }),
        tripId: "otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA",
      }),
    ]);

    const [stopEventRequest] = ojpBodies("OJPStopEventRequest");
    const location = xmlSection(stopEventRequest ?? "", "Location");
    expect(xmlText(xmlSection(location ?? "", "PlaceRef"), "siri:StopPointRef")).toBe("8507000");
    const stopEventParams = xmlSection(stopEventRequest ?? "", "Params");
    expect(xmlText(stopEventParams, "StopEventType")).toBe("departure");
    expect(xmlText(stopEventParams, "NumberOfResults")).toBe("30");
  });

  it("builds Swiss stop infrastructure from master data and accessibility datasets", async () => {
    const provider = await loadProvider();

    const infrastructure = await provider.getStopInfrastructure("otdch:8507000");

    expect(infrastructure).toEqual(
      expect.objectContaining({
        canonicalStop: expect.objectContaining({
          id: "otdch:ch:1:sloid:7000",
          level: "parent_stop",
          name: "Bern",
        }),
        childStops: expect.arrayContaining([
          expect.objectContaining({
            id: "otdch:ch:1:sloid:7000:5",
            level: "child_stop",
          }),
        ]),
        parking: expect.arrayContaining([
          expect.objectContaining({
            id: "otdch:ch:1:sloid:7000:parking",
            name: "Park+Rail",
          }),
        ]),
        platforms: expect.arrayContaining([
          expect.objectContaining({
            id: "otdch:ch:1:sloid:7000:5:10",
            publicCode: "10",
          }),
        ]),
        stationIntelligence: expect.objectContaining({
          complexity: "regional_hub",
          hasParking: true,
        }),
      }),
    );
    expect(infrastructure?.accessibility).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Step-free access", available: true }),
        expect.objectContaining({ label: "Wheelchair-accessible toilet", available: true }),
      ]),
    );
  });

  it.each([{ modes: ["TRAM"] }, { deutschlandticketOnly: true }])(
    "declines %j before acquiring an unrestricted Swiss rail plan",
    async (filter) => {
      const provider = await loadProvider();
      const plan = await provider.planTrip({
        from: { lat: 46.948, lng: 7.438 },
        to: { lat: 46.758, lng: 7.629 },
        departureTime: "2025-02-03T14:45:00Z",
        ...filter,
      });

      expect(plan).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("allows all transit modes when TRANSIT is present", async () => {
    const provider = await loadProvider();
    const plan = await provider.planTrip({
      from: { lat: 46.948, lng: 7.438 },
      to: { lat: 46.758, lng: 7.629 },
      departureTime: "2025-02-03T14:45:00Z",
      modes: ["TRAM", "TRANSIT"],
    });

    expect(plan?.itineraries[0]?.legs[1]?.route?.shortName).toBe("IC6");
  });

  it("asks for an arrival at the destination when the trip has to arrive by a time", async () => {
    const provider = await loadProvider();

    await provider.planTrip({
      from: { lat: 46.948, lng: 7.438 },
      to: { lat: 46.758, lng: 7.629 },
      arrivalTime: "2025-02-03T15:30:00Z",
    });

    const [tripRequest] = ojpBodies("OJPTripRequest");
    expect(xmlText(xmlSection(tripRequest ?? "", "Destination"), "DepArrTime")).toBe(
      "2025-02-03T15:30:00Z",
    );
    expect(xmlSection(tripRequest ?? "", "Origin")).not.toContain("DepArrTime");
    expect(tripRequest).not.toContain("ArriveBy");
  });

  it("maps OJP trip results and resolves TripInfo geometry from the encoded journey id", async () => {
    const provider = await loadProvider();

    const plan = await provider.planTrip({
      from: { lat: 46.948, lng: 7.438 },
      to: { lat: 46.758, lng: 7.629 },
      departureTime: "2025-02-03T14:45:00Z",
    });

    expect(plan?.itineraries).toHaveLength(1);
    expect(plan?.itineraries[0]?.distanceMeters).toBe(31_250);
    const products = [
      expect.objectContaining({
        amount: 24,
        authorityName: "NOVA",
        authorityRef: "NOVA",
        currency: "CHF",
        id: "fp-1",
        netAmount: 22.28,
        travelClass: "second",
      }),
      expect.objectContaining({ amount: 42, id: "fp-2", travelClass: "first" }),
    ];
    expect(plan?.itineraries[0]?.fare).toEqual(
      expect.objectContaining({
        results: [{ fromLegId: "2", products, toLegId: "2" }],
        source: "ojpfare",
        // The classes are two choices for one ride, not two tickets.
        transfers: [{ legProducts: [[products]] }],
      }),
    );
    const itinerary = nth(plan?.itineraries ?? [], 0);
    expect(itinerary.walkDistance).toBe(250);
    expect(itinerary.legs[0]?.durationSeconds).toBe(180);
    expect(itinerary.legs[1]).toEqual(
      expect.objectContaining({
        alightNameSuffix: "Gleis 3",
        boardNameSuffix: "Gleis 10",
        effectiveFareLegIndex: 0,
        fareTransferIndex: 0,
        formation: [
          {
            operatorRef: "SBB",
            operatingDayRef: "2025-02-03",
            trainNumber: "IC6-419",
          },
        ],
        occupancy: "medium",
        route: expect.objectContaining({ shortName: "IC6" }),
        routeId: "otdch:ojp:91006:H",
        serviceInfo: expect.objectContaining({
          journeyRef: "ojp-92-12-_-j25-1-419-TA",
          occupancy: "medium",
          occupancyRaw: "standingAvailable",
          vehicleRef: "TRAIN:1",
        }),
        tripId: "otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA",
      }),
    );
    const leg = nth(nth(plan?.itineraries ?? [], 0).legs, 0);
    expect(leg.effectiveFareLegIndex).toBeUndefined();
    expect(leg.fareTransferIndex).toBeUndefined();
    expect(itinerary.legs.map(({ startTime, endTime }) => [startTime, endTime])).toEqual([
      ["2025-02-03T14:45:00Z", "2025-02-03T14:48:00.000Z"],
      ["2025-02-03T14:48:00Z", "2025-02-03T15:16:00Z"],
    ]);

    const [tripRequest] = ojpBodies("OJPTripRequest");
    const origin = xmlSection(tripRequest ?? "", "Origin");
    const destination = xmlSection(tripRequest ?? "", "Destination");
    expect(xmlText(origin, "siri:Latitude")).toBe("46.948");
    expect(xmlText(origin, "siri:Longitude")).toBe("7.438");
    expect(xmlText(destination, "siri:Latitude")).toBe("46.758");
    expect(xmlText(destination, "siri:Longitude")).toBe("7.629");
    expect(new Date(xmlText(origin, "DepArrTime") ?? "").toISOString()).toBe(
      "2025-02-03T14:45:00.000Z",
    );

    const [fareRequest] = ojpBodies("OJPFareRequest", OJP_FARE_ENDPOINT);
    const fareTrip = xmlSection(xmlSection(fareRequest ?? "", "TripFareRequest") ?? "", "Trip");
    expect(xmlText(fareTrip, "Id")).toBe("trip-1");

    const geometry = await provider.getLegGeometry(
      "otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA",
      "otdch:ch:1:sloid:7000:5:10",
      "otdch:ch:1:sloid:7100:3:4",
    );

    expect(geometry).toMatchObject({
      type: "LineString",
      coordinates: [
        [7.4393, 46.949],
        [7.5, 46.85],
        [7.629, 46.758],
      ],
    });

    const tripInfoRequests = ojpBodies("OJPTripInfoRequest");
    expect(tripInfoRequests.length).toBeGreaterThan(0);
    for (const tripInfoRequest of tripInfoRequests) {
      expect(xmlText(tripInfoRequest, "JourneyRef")).toBe("ojp-92-12-_-j25-1-419-TA");
      expect(xmlText(tripInfoRequest, "OperatingDayRef")).toBe("2025-02-03");
    }

    const journey = await provider.getVehicleJourney("otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA");

    expect(journey).toEqual(
      expect.objectContaining({
        formation: [
          {
            operatorRef: "SBB",
            operatingDayRef: "2025-02-03",
            trainNumber: "IC6-419",
          },
        ],
        formationDetails: expect.objectContaining({
          operatorCode: "SBBP",
          seats: 520,
          shortFormation: "A-B",
          source: "opentransportdata.swiss/formation",
          trainNumber: "419",
          vehicleCount: 2,
          vehicles: [
            expect.objectContaining({
              bikeSpaces: 4,
              hasAirConditioning: true,
              hasToilet: true,
              seatsFirstClass: 80,
              seatsSecondClass: 180,
              typeCode: "IC2000",
              wheelchairSpaces: 2,
            }),
          ],
        }),
        id: "otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA",
        name: "IC6",
        occupancy: "medium",
        remarks: [
          {
            text: "Bike spaces limited",
            type: "info",
            contributors: [{ sourceId: "opentransportdata-ch-ojp", name: "ojp" }],
          },
        ],
        serviceInfo: expect.objectContaining({
          occupancy: "medium",
          occupancyRaw: "standingAvailable",
          operatorAbbreviation: "SBB",
          operatorName: "Swiss Federal Railways SBB",
          operatorOrganisationNumber: "11",
          operatorParticipantRef: "SBBP",
        }),
        stops: [
          expect.objectContaining({ name: "Bern", stopId: "otdch:ch:1:sloid:7000:5:10" }),
          expect.objectContaining({ name: "Münsingen", stopId: "otdch:ch:1:sloid:7050:0:1" }),
          expect.objectContaining({ name: "Thun", stopId: "otdch:ch:1:sloid:7100:3:4" }),
        ],
      }),
    );
    // Thun has neither an OJP position nor master data: it stays in the stop list, unplaced.
    expect(journey?.stops.at(-1)).not.toHaveProperty("lat");
    expect(journey?.stops[1]).toMatchObject({ lat: 46.873069, lng: 7.561356 });
  });

  it("maps GTFS-SA alerts and matches Swiss stop alerts across DIDOK/SLOID forms", async () => {
    const provider = await loadProvider();

    const alerts = await provider.getStopAlerts("otdch:8507000");

    expect(alerts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          affectedStopIds: expect.arrayContaining(["otdch:8507000", "otdch:ch:1:sloid:7000"]),
          severity: "warning",
          title: "Accessibility disruption",
        }),
      ]),
    );
  });

  function failAlertFeeds(endpoints: string[]) {
    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (endpoints.some((endpoint) => url.startsWith(endpoint))) {
        return new Response("unavailable", { status: 503 });
      }
      if (!defaultImpl) throw new Error(`Unexpected request without default mock: ${url}`);
      return defaultImpl(input, init);
    });
  }

  it("prefers SIRI validity over publication on the stop board", async () => {
    const provider = await loadProvider();
    const alerts = await provider.getStopAlerts("otdch:8507000");
    const visible = (time: string) =>
      alerts.filter((a) => inStopAlertWindow(a, Date.parse(time))).map((a) => a.title);

    expect(visible("2025-01-03T15:00:00Z")).toContain("Lift unavailable");
    expect(visible("2025-01-03T15:00:00Z")).not.toContain("Track closure");
    expect(visible("2025-02-02T14:00:00Z")).toContain("Track closure");
    expect(visible("2025-02-02T14:00:00Z")).not.toContain("Lift unavailable");
    expect(visible("2025-02-03T18:00:00Z")).not.toContain("Track closure");
  });

  it("keeps GTFS-SA stop alerts when the SIRI-SX feeds fail", async () => {
    const provider = await loadProvider();
    failAlertFeeds([SIRI_SX_UNPLANNED_ENDPOINT, SIRI_SX_ENDPOINT]);

    const alerts = await provider.getStopAlerts("otdch:8507000");

    expect(alerts.map((alert) => alert.title)).toContain("Accessibility disruption");
  });

  it("reports stop alerts as unavailable when every alert feed fails", async () => {
    const provider = await loadProvider();
    failAlertFeeds([GTFS_SA_ENDPOINT, SIRI_SX_UNPLANNED_ENDPOINT, SIRI_SX_ENDPOINT]);

    await expect(provider.getStopAlerts("otdch:8507000")).rejects.toThrow(
      "Swiss alert feeds unavailable",
    );
  });

  it("fills missing Swiss occupancy from the daily forecast dataset", async () => {
    const provider = await loadProvider();
    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === OJP_ENDPOINT && String(init?.body ?? "").includes("OJPStopEventRequest")) {
        return new Response(STOP_EVENT_RESPONSE_NO_OCCUPANCY_XML, { status: 200 });
      }
      if (!defaultImpl) {
        throw new Error(`Unexpected request without default mock: ${url}`);
      }
      return defaultImpl(input, init);
    });

    const departures = await provider.getDepartures("otdch:8507000", 30);
    expect(contributorsForField(nth(departures, 0), "occupancy").map((r) => r.sourceId)).toEqual([
      "opentransportdata-ch-occupancy-forecast",
    ]);
    expect(
      contributorsForField(nth(departures, 0), "serviceInfo.occupancy").map((r) => r.sourceId),
    ).toEqual(["opentransportdata-ch-occupancy-forecast"]);

    expect(departures).toEqual([
      expect.objectContaining({
        occupancy: "high",
        serviceInfo: expect.objectContaining({
          occupancy: "high",
          occupancyRaw: "fewSeatsAvailable",
          occupancySource: "opentransportdata.swiss/occupancy-forecast",
        }),
      }),
    ]);
  });

  it("exposes Swiss route detail endpoints from observed OJP departures", async () => {
    const provider = await loadProvider();

    const routes = await provider.getRoutesForStop("otdch:8507000");

    expect(routes).toEqual([
      expect.objectContaining({
        id: "otdch:ojp:91006:H",
        longName: "Thun",
        mode: "rail",
        operatorName: "Swiss Federal Railways SBB",
        shortName: "IC6",
      }),
    ]);

    expect(await provider.getRoute("otdch:ojp:91006:H")).toEqual(
      expect.objectContaining({
        id: "otdch:ojp:91006:H",
        longName: "Thun",
        mode: "rail",
        operatorName: "Swiss Federal Railways SBB",
        shortName: "IC6",
      }),
    );

    const stops = await provider.getRouteStops("otdch:ojp:91006:H");
    expect(stops).toEqual([
      expect.objectContaining({
        id: "otdch:ch:1:sloid:7000:5:10",
        name: "Bern",
        platformCode: "10",
        sequence: 1,
        lat: expect.any(Number),
        lng: expect.any(Number),
      }),
      expect.objectContaining({
        id: "otdch:ch:1:sloid:7050:0:1",
        name: "Münsingen",
        sequence: 2,
      }),
      // Thun has neither an OJP position nor master data: it stays in the list, unplaced.
      expect.objectContaining({ name: "Thun", sequence: 3 }),
    ]);
    expect(stops[2]).not.toHaveProperty("lat");
    expect(stops[2]).not.toHaveProperty("lng");
  });

  it("merges Swiss SIRI-SX situations into route alerts", async () => {
    const provider = await loadProvider();

    await provider.getRoutesForStop("otdch:8507000");
    const alerts = await provider.getRouteAlerts("otdch:ojp:91006:H");

    expect(alerts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          affectedStopIds: expect.arrayContaining(["otdch:8507000"]),
          severity: "critical",
          title: "Track closure",
        }),
      ]),
    );
  });
});

it("captures OJP search and static master infrastructure as distinct acquisition receipts", async () => {
  const provider = await loadProvider();
  const stops = await provider.searchByName("Bern", 5);
  const infrastructure = await provider.getStopInfrastructure("otdch:8507000");
  expect(nth(stops, 0).contributors?.map((receipt) => receipt.sourceId)).toContain(
    "opentransportdata-ch-ojp",
  );
  expect(infrastructure?.contributors?.map((receipt) => receipt.sourceId)).toEqual([
    "opentransportdata-ch-master-data",
  ]);
  expect(infrastructure?.platforms[0]?.contributors?.map((receipt) => receipt.sourceId)).toEqual([
    "opentransportdata-ch-master-data",
  ]);
});

it("credits retained SIRI business metadata fields independently of realtime catalogue fields", async () => {
  const provider = await loadProvider();
  const departures = await provider.getDepartures("otdch:8507000", 60);
  expect(nth(departures, 0).serviceInfo?.operatorParticipantRef).toBe("SBBP");
  expect(nth(departures, 0).contributors?.map((receipt) => receipt.sourceId)).toContain(
    "opentransportdata-ch-go-siri-sx",
  );
});

it("credits changed GTFS-RT fields and nested cancellation without replacing scheduled owners", async () => {
  const provider = await loadProvider();
  const departures = await provider.getDepartures("otdch:8507000", 30);
  const departure = nth(departures, 0);
  expect(departure.canceled).toBe(true);
  expect(contributorsForField(departure, "serviceInfo.canceled").map((r) => r.sourceId)).toEqual([
    "opentransportdata-ch-gtfs-rt",
  ]);
  expect(departure.contributors?.map((r) => r.sourceId)).toContain("opentransportdata-ch-gtfs-rt");
  expect(contributorsForField(departure, "canceled").map((r) => r.sourceId)).toEqual([
    "opentransportdata-ch-gtfs-rt",
  ]);
  expect(contributorsForField(departure, "expectedAt").map((r) => r.sourceId)).toEqual([
    "opentransportdata-ch-ojp",
  ]);
  expect(departure.serviceInfo?.contributors?.map((r) => r.sourceId)).toContain(
    "opentransportdata-ch-gtfs-rt",
  );
  expect(
    contributorsForField(departure.serviceInfo ?? {}, "canceled").map((r) => r.sourceId),
  ).toEqual(["opentransportdata-ch-gtfs-rt"]);
});

it("credits retained GTFS-RT missing times but excludes a no-op update", async () => {
  const provider = await loadProvider();
  const defaultImpl = fetchMock.getMockImplementation();
  fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
    if (String(input) === OJP_ENDPOINT && String(init?.body ?? "").includes("OJPStopEventRequest"))
      return new Response(
        STOP_EVENT_RESPONSE_XML.replace(/<EstimatedTime>.*?<\/EstimatedTime>/gs, ""),
      );
    if (!defaultImpl) throw new Error("missing fixture");
    return defaultImpl(input, init);
  });
  const departure = nth(await provider.getDepartures("otdch:8507000", 30), 0);
  expect(departure.delaySeconds).toBe(120);
  expect(contributorsForField(departure, "delaySeconds").map((r) => r.sourceId)).toEqual([
    "opentransportdata-ch-gtfs-rt",
  ]);
  expect(contributorsForField(departure, "expectedAt").map((r) => r.sourceId)).toEqual([
    "opentransportdata-ch-gtfs-rt",
  ]);
  const noOpProvider = await loadProvider();
  fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
    if (String(input) === GTFS_RT_ENDPOINT)
      return new Response(
        encodeSwissTripUpdates([
          {
            originalTripId: "ojp-92-12-_-j25-1-419-TA",
            startDate: "20250203",
            stops: [{ stopId: "ch:1:sloid:7000:5:10", stopSequence: 1, delaySeconds: 120 }],
          },
        ]),
      );
    if (!defaultImpl) throw new Error("missing fixture");
    return defaultImpl(input, init);
  });
  const unchanged = nth(await noOpProvider.getDepartures("otdch:8507000", 30), 0);
  expect(unchanged.delaySeconds).toBe(60);
  expect(unchanged.contributors?.map((r) => r.sourceId)).not.toContain(
    "opentransportdata-ch-gtfs-rt",
  );
  expect(unchanged.serviceInfo?.contributors?.map((r) => r.sourceId)).not.toContain(
    "opentransportdata-ch-gtfs-rt",
  );
});

describe("Swiss GTFS-RT journey matching", () => {
  const JOURNEY = "ojp-92-12-_-j25-1-419-TA";
  const BERN = "ch:1:sloid:7000:5:10";

  /** The board without its own realtime fields, so any overlay is visible. */
  async function departureWith(
    updates: SwissTripUpdateFixture[],
    stopEventXml: (xml: string) => string = (xml) => xml,
  ) {
    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      if (String(input) === GTFS_RT_ENDPOINT) return new Response(encodeSwissTripUpdates(updates));
      if (
        String(input) === OJP_ENDPOINT &&
        String(init?.body ?? "").includes("OJPStopEventRequest")
      )
        return new Response(
          stopEventXml(
            STOP_EVENT_RESPONSE_XML.replace(/<EstimatedTime>.*?<\/EstimatedTime>/gs, ""),
          ),
        );
      if (!defaultImpl) throw new Error("missing fixture");
      return defaultImpl(input, init);
    });
    const provider = await loadProvider();
    return nth(await provider.getDepartures("otdch:8507000", 30), 0);
  }

  it("ignores another journey's cancellation and delay at the same stop", async () => {
    const departure = await departureWith([
      {
        originalTripId: "ch:1:sjyid:100001:2181-001",
        startDate: "20250203",
        stops: [{ stopId: BERN, stopSequence: 1, skipped: true }],
      },
      {
        originalTripId: "ch:1:sjyid:100001:2183-001",
        startDate: "20250203",
        stops: [{ stopId: BERN, stopSequence: 1, delaySeconds: 180 }],
      },
      { startDate: "20250203", stops: [{ stopId: BERN, stopSequence: 1, delaySeconds: 240 }] },
    ]);

    expect(departure.canceled).toBeUndefined();
    expect(departure.delaySeconds).toBeUndefined();
    expect(departure.expectedAt).toBeUndefined();
  });

  it("ignores the same journey on another day", async () => {
    const departure = await departureWith([
      {
        originalTripId: JOURNEY,
        startDate: "20250202",
        stops: [{ stopId: BERN, stopSequence: 1, delaySeconds: 180 }],
      },
    ]);

    expect(departure.delaySeconds).toBeUndefined();
  });

  it("applies a delay of more than 20 minutes", async () => {
    const departure = await departureWith([
      {
        originalTripId: JOURNEY,
        startDate: "20250203",
        stops: [{ stopId: BERN, stopSequence: 1, delaySeconds: 45 * 60 }],
      },
    ]);

    expect(departure.delaySeconds).toBe(45 * 60);
    expect(departure.expectedAt).toBe("2025-02-03T15:32:00.000Z");
  });

  it("applies a whole-trip cancellation that lists no stops", async () => {
    const departure = await departureWith([
      { originalTripId: JOURNEY, startDate: "20250203", canceled: true },
    ]);

    expect(departure.canceled).toBe(true);
  });

  it("dates the journey by its Swiss calendar day at its first stop", async () => {
    const update = (startDate: string, delaySeconds: number): SwissTripUpdateFixture => ({
      originalTripId: JOURNEY,
      startDate,
      stops: [{ stopId: BERN, stopSequence: 2, delaySeconds }],
    });
    // Leaves its first stop at 23:50 on 2 February and Bern at 01:30 on the 3rd, Swiss time.
    const departure = await departureWith(
      [update("20250203", 60), update("20250202", 300)],
      (xml) =>
        xml
          .replace("2025-02-03T14:47:00Z", "2025-02-03T00:30:00Z")
          .replace("<Order>1</Order>", "<Order>2</Order>")
          .replace(
            "<ThisCall>",
            `<PreviousCall><CallAtStop>
             <siri:StopPointRef>ch:1:sloid:7100:3:4</siri:StopPointRef>
             <StopPointName><Text>Thun</Text></StopPointName>
             <Order>1</Order>
             <ServiceDeparture><TimetabledTime>2025-02-02T22:50:00Z</TimetabledTime></ServiceDeparture>
           </CallAtStop></PreviousCall><ThisCall>`,
          ),
    );

    expect(departure.delaySeconds).toBe(300);
  });

  it("dates a journey that starts after midnight by its Swiss day", async () => {
    const departure = await departureWith(
      [
        {
          originalTripId: JOURNEY,
          startDate: "20250203",
          stops: [{ stopId: BERN, stopSequence: 1, delaySeconds: 300 }],
        },
      ],
      (xml) => xml.replace("2025-02-03T14:47:00Z", "2025-02-02T23:15:00Z"),
    );

    expect(departure.delaySeconds).toBe(300);
  });

  it("uses the call's own update when the journey serves the stop twice", async () => {
    const departure = await departureWith([
      {
        originalTripId: JOURNEY,
        startDate: "20250203",
        stops: [
          { stopId: BERN, stopSequence: 1, delaySeconds: 180 },
          { stopId: BERN, stopSequence: 9, delaySeconds: 60 },
        ],
      },
    ]);

    expect(departure.delaySeconds).toBe(180);
  });
});

it("captures secondary journey forecast fields and keeps the archive's original receipt across config changes", async () => {
  const defaultImpl = fetchMock.getMockImplementation();
  fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
    if (String(input) === OJP_ENDPOINT && String(init?.body ?? "").includes("OJPTripInfoRequest"))
      return new Response(TRIP_INFO_RESPONSE_XML.replace(/<Occupancy>.*?<\/Occupancy>/gs, ""));
    if (!defaultImpl) throw new Error("missing fixture");
    return defaultImpl(input, init);
  });
  const original = {
    sourceId: "opentransportdata-ch-occupancy-forecast",
    name: "Original forecast",
    notes: "Original notice",
  };
  const provider = await loadProvider({ [original.sourceId]: [original] });
  const datasets = provider.testDatasets;
  const journey = await provider.getVehicleJourney("otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA");
  expect(journey?.serviceInfo?.occupancySource).toBe("opentransportdata.swiss/occupancy-forecast");
  expect(journey?.serviceInfo?.contributors).toContainEqual(original);
  expect(contributorsForField(journey?.serviceInfo ?? {}, "occupancy")).toEqual([original]);
  expect(
    contributorsForField(journey?.serviceInfo ?? {}, "trainNumber").map((r) => r.sourceId),
  ).not.toContain(original.sourceId);
  const cached = await datasets.loadSwissOccupancyForecastDataset("2025-02-03", "11");
  original.name = "Changed registry";
  expect(cached?.contributors).toEqual([{ ...original, name: "Original forecast" }]);
  const again = await provider.getVehicleJourney("otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA");
  expect(contributorsForField(again?.serviceInfo ?? {}, "occupancy")).toEqual([
    { ...original, name: "Original forecast" },
  ]);
});

it("keeps deferred A mapping receipts separate from B and fences observed routes after invalidation", async () => {
  const sourceId = "opentransportdata-ch-ojp";
  const a = { sourceId, name: "Generation A" };
  const b = { sourceId, name: "Generation B" };
  const first = await loadProvider({ [sourceId]: [a] });
  const original = fetchMock.getMockImplementation();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = false;
  let held = false;
  fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
    if (
      !held &&
      String(input) === OJP_ENDPOINT &&
      String(init?.body).includes("OJPStopEventRequest")
    ) {
      held = true;
      waiting = true;
      await hold;
    }
    if (!original) throw new Error("missing fixture");
    return original(input, init);
  });
  const pending = first.getDepartures("otdch:8507000", 30);
  await vi.waitFor(() => expect(waiting).toBe(true));
  const second = await loadProvider({ [sourceId]: [b] });
  const fresh = await second.getDepartures("otdch:8507000", 30);
  expect(fresh[0]?.contributors).toContainEqual(b);
  first.testCache.invalidate();
  release();
  expect((await pending)[0]?.contributors).toContainEqual(a);
  expect(await first.getRoute("otdch:ojp:91006:H")).toBeNull();
  expect((await second.getRoute("otdch:ojp:91006:H"))?.contributors).toContainEqual(b);
});

it("rejects cached observations whose acquired source is now disallowed", async () => {
  let allowed = true;
  const provider = await loadProvider(
    {},
    { isSourceAllowed: async (id) => id !== "opentransportdata-ch-ojp" || allowed },
  );
  await provider.getDepartures("otdch:8507000", 30);
  expect(await provider.getRoute("otdch:ojp:91006:H")).not.toBeNull();
  allowed = false;
  await expect(provider.getRoute("otdch:ojp:91006:H")).rejects.toThrow(/policy/);
});

it("shares route observations across matching replicas with original expiry and receipt isolation", async () => {
  const shared = memoryCache();
  const first = await loadProvider({}, { cache: shared });
  await first.getDepartures("otdch:8507000", 30);
  const expected = await first.getRoute("otdch:ojp:91006:H");
  expect(expected).not.toBeNull();
  const observation = [...shared.store.entries()].find(([key]) => key.includes(":observed:"));
  if (!observation) throw new Error("shared observation missing");
  const at = (observation[1].value as { expiresAt: number }).expiresAt;
  const second = await loadProvider({}, { cache: shared });
  const before = fetchMock.mock.calls.length;
  vi.spyOn(Date, "now").mockReturnValue(at - 1);
  expect(await second.getRoute("otdch:ojp:91006:H")).toEqual(expected);
  expect(fetchMock.mock.calls.length).toBe(before);
  vi.spyOn(Date, "now").mockReturnValue(at + 1);
  expect(await second.getRoute("otdch:ojp:91006:H")).toBeNull();
  vi.spyOn(Date, "now").mockReturnValue(at - 1);
  const otherReceipt = await loadProvider(
    {
      "opentransportdata-ch-ojp": [
        { sourceId: "opentransportdata-ch-ojp", name: "Changed receipt" },
      ],
    },
    { cache: shared },
  );
  expect(await otherReceipt.getRoute("otdch:ojp:91006:H")).toBeNull();
  const otherConfig = await loadProvider({}, { cache: shared, config: { requestLanguage: "fr" } });
  expect(await otherConfig.getRoute("otdch:ojp:91006:H")).toBeNull();
});

it("does not return or retain a shared observation that resolves after invalidation", async () => {
  const shared = memoryCache();
  const first = await loadProvider({}, { cache: shared });
  await first.getDepartures("otdch:8507000", 30);
  const second = await loadProvider({}, { cache: shared });
  const original = shared.cache.get.bind(shared.cache);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = false;
  vi.spyOn(shared.cache, "get").mockImplementation(async (key) => {
    const value = await original(key);
    if (key.includes(":observed:")) {
      waiting = true;
      await hold;
    }
    return value;
  });
  const pending = second.getRoute("otdch:ojp:91006:H");
  await vi.waitFor(() => expect(waiting).toBe(true));
  shared.invalidate();
  release();
  expect(await pending).toBeNull();
  expect(await second.getRoute("otdch:ojp:91006:H")).toBeNull();
});

it("captures the local observation fence before waiting for the shared writer", async () => {
  const shared = memoryCache();
  const capture = shared.cache.captureWriter?.bind(shared.cache);
  if (!capture) throw new Error("fixture writer missing");
  let waiting = false;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(shared.cache, "captureWriter").mockImplementationOnce(async () => {
    const writer = await capture();
    waiting = true;
    await hold;
    return writer;
  });
  const provider = await loadProvider({}, { cache: shared });
  const pending = provider.getDepartures("otdch:8507000", 30);
  await vi.waitFor(() => expect(waiting).toBe(true));
  shared.invalidate();
  release();
  expect((await pending).length).toBeGreaterThan(0);
  expect([...shared.store.keys()].some((key) => key.includes(":observed:"))).toBe(false);
  expect(await provider.getRoute("otdch:ojp:91006:H")).toBeNull();
});

it("keeps observations local after a writer capture failure", async () => {
  const shared = memoryCache();
  vi.spyOn(shared.cache, "captureWriter").mockRejectedValue(new Error("Redis unavailable"));
  const provider = await loadProvider({}, { cache: shared });
  await provider.getDepartures("otdch:8507000", 30);
  expect(await provider.getRoute("otdch:ojp:91006:H")).not.toBeNull();
  expect([...shared.store.keys()].some((key) => key.includes(":observed:"))).toBe(false);
});

it("merges concurrent first observations after deferred shared misses", async () => {
  const shared = memoryCache();
  const provider = await loadProvider({}, { cache: shared });
  const original = shared.cache.get.bind(shared.cache);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let misses = 0;
  vi.spyOn(shared.cache, "get").mockImplementation(async (key) => {
    const value = await original(key);
    if (key.endsWith(":ojp:91006:H") && misses < 2) {
      misses++;
      await hold;
    }
    return value;
  });
  const first = provider.getDepartures("otdch:8507000", 30);
  const second = provider.getDepartures("otdch:8507100", 30);
  await vi.waitFor(() => expect(misses).toBe(2));
  release();
  await Promise.all([first, second]);
  const entry = [...shared.store.entries()].find(([key]) => key.endsWith(":ojp:91006:H"));
  expect((entry?.[1].value as { hintStopIds: string[] }).hintStopIds).toEqual(
    expect.arrayContaining(["otdch:8507000", "otdch:8507100"]),
  );
});

it("does not let a delayed shared observation overwrite newer local data", async () => {
  const shared = memoryCache();
  const first = await loadProvider({}, { cache: shared });
  await first.getDepartures("otdch:8507000", 30);
  const second = await loadProvider({}, { cache: shared });
  const get = shared.cache.get.bind(shared.cache);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  vi.spyOn(shared.cache, "get").mockImplementation(async (key) => {
    const value = await get(key);
    if (key.endsWith(":ojp:91006:H") && !held) {
      held = true;
      await hold;
    }
    return value;
  });
  const pending = second.getRoute("otdch:ojp:91006:H");
  await vi.waitFor(() => expect(held).toBe(true));
  const fetch = fetchMock.getMockImplementation();
  fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
    if (!fetch) throw new Error("missing fixture");
    const response = await fetch(input, init);
    if (String(input) === OJP_ENDPOINT && String(init?.body).includes("OJPStopEventRequest"))
      return new Response(
        (await response.text()).replaceAll("<Text>IC6</Text>", "<Text>IC99</Text>"),
      );
    return response;
  });
  await second.getDepartures("otdch:8507100", 30);
  release();
  expect((await pending)?.shortName).toBe("IC99");
  expect((await second.getRoute("otdch:ojp:91006:H"))?.shortName).toBe("IC99");
});

describe("OJP without a GTFS-RT update", () => {
  function serveOjp(rewrite: { stopEvent?: string; trip?: string; tripInfo?: string }) {
    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (String(input) === GTFS_RT_ENDPOINT)
        return new Response(
          new Uint8Array(encodeGtfsRtFeed({ header: { gtfsRealtimeVersion: "2.0" }, entity: [] })),
        );
      if (
        String(input) === OJP_ENDPOINT &&
        rewrite.stopEvent &&
        body.includes("OJPStopEventRequest")
      )
        return new Response(rewrite.stopEvent);
      if (String(input) === OJP_ENDPOINT && rewrite.trip && body.includes("OJPTripRequest"))
        return new Response(rewrite.trip);
      if (String(input) === OJP_ENDPOINT && rewrite.tripInfo && body.includes("OJPTripInfoRequest"))
        return new Response(rewrite.tripInfo);
      if (!defaultImpl) throw new Error("missing fixture");
      return defaultImpl(input, init);
    });
  }

  it.each(["remainInVehicle", "changeWithinVehicle"])(
    "keeps %s on board between rides without adding a transfer walk",
    async (transferType) => {
      const provider = await loadProvider();
      serveOjp({
        trip: TRIP_RESPONSE_XML.replace(
          "<EndTime>2025-02-03T15:16:00Z",
          "<EndTime>2025-02-03T15:31:00Z",
        )
          .replace("PT31M", "PT46M")
          .replace(
            "</Trip>",
            `
            <Leg><Id>3</Id><TransferLeg>
              <TransferType>${transferType}</TransferType>
              <Duration>PT5M</Duration>
              <Length>100</Length>
            </TransferLeg></Leg>
            <Leg><Id>4</Id><TimedLeg>
              <LegBoard>
                <siri:StopPointRef>ch:1:sloid:7100:3:4</siri:StopPointRef>
                <ServiceDeparture><TimetabledTime>2025-02-03T15:21:00Z</TimetabledTime></ServiceDeparture>
              </LegBoard>
              <LegAlight>
                <ServiceArrival><TimetabledTime>2025-02-03T15:31:00Z</TimetabledTime></ServiceArrival>
              </LegAlight>
              <Service><PublishedServiceName><Text>IC8</Text></PublishedServiceName></Service>
            </TimedLeg></Leg>
          </Trip>`,
          ),
      });
      const plan = await provider.planTrip({
        from: { lat: 46.948, lng: 7.438 },
        to: { lat: 46.758, lng: 7.629 },
        departureTime: "2025-02-03T14:45:00Z",
      });
      expect(plan?.itineraries[0]).toMatchObject({
        walkDistance: 250,
        transfers: 0,
        legs: [
          { mode: "walking", durationSeconds: 180 },
          { route: { shortName: "IC6" } },
          {
            route: { shortName: "IC8" },
            interlineWithPrevious: true,
            intermodal: { transferType, durationSeconds: 300 },
            startTime: "2025-02-03T15:21:00Z",
          },
        ],
      });
    },
  );

  it("counts only the walk when a transfer includes a buffer", async () => {
    const provider = await loadProvider();
    serveOjp({
      trip: TRIP_RESPONSE_XML.replaceAll("ContinuousLeg", "TransferLeg").replace(
        "<Length>250</Length>",
        "<WalkDuration>PT2M</WalkDuration><BufferTime>PT1M</BufferTime>",
      ),
    });
    const plan = await provider.planTrip({
      from: { lat: 46.948, lng: 7.438 },
      to: { lat: 46.758, lng: 7.629 },
      departureTime: "2025-02-03T14:45:00Z",
    });
    expect(plan?.itineraries[0]?.legs[0]).toMatchObject({
      durationSeconds: 120,
      intermodal: { durationSeconds: 180, bufferTimeSeconds: 60 },
    });
  });

  it("names where an arriving service comes from", async () => {
    const provider = await loadProvider();
    serveOjp({
      stopEvent: STOP_EVENT_RESPONSE_XML.replace(
        "<ServiceDeparture>",
        "<ServiceArrival><TimetabledTime>2025-02-03T14:46:00Z</TimetabledTime></ServiceArrival><ServiceDeparture>",
      ).replace(
        "<DestinationText>",
        "<OriginText><Text>Basel</Text></OriginText><DestinationText>",
      ),
    });
    const arrival = nth(await provider.getArrivals("otdch:8507000", 30), 0);
    expect(arrival).toMatchObject({ headsign: "Basel", scheduledAt: "2025-02-03T14:46:00Z" });
  });

  it("marks a departure whose OJP service is cancelled", async () => {
    const provider = await loadProvider();
    serveOjp({
      stopEvent: STOP_EVENT_RESPONSE_XML.replace(
        "<OperatingDayRef>2025-02-03</OperatingDayRef>",
        "<OperatingDayRef>2025-02-03</OperatingDayRef><Cancelled>true</Cancelled>",
      ),
    });
    const departure = nth(await provider.getDepartures("otdch:8507000", 30), 0);
    expect(departure.canceled).toBe(true);
    expect(departure.serviceInfo?.canceled).toBe(true);
    expect(contributorsForField(departure, "canceled").map((r) => r.sourceId)).toEqual([
      "opentransportdata-ch-ojp",
    ]);
  });

  it("marks a departure whose stop the service no longer calls at", async () => {
    const provider = await loadProvider();
    serveOjp({
      stopEvent: STOP_EVENT_RESPONSE_XML.replace(
        "<Order>1</Order>",
        "<Order>1</Order><NotServicedStop>true</NotServicedStop>",
      ),
    });
    const departure = nth(await provider.getDepartures("otdch:8507000", 30), 0);
    expect(departure.canceled).toBe(true);
    expect(departure.serviceInfo?.canceled).toBeUndefined();
  });

  it("keeps a running service uncancelled", async () => {
    const provider = await loadProvider();
    serveOjp({ stopEvent: STOP_EVENT_RESPONSE_XML });
    const departure = nth(await provider.getDepartures("otdch:8507000", 30), 0);
    expect(departure.canceled).toBeUndefined();
  });

  it("marks a journey leg whose OJP service is cancelled", async () => {
    const provider = await loadProvider();
    serveOjp({
      trip: TRIP_RESPONSE_XML.replace(
        "<VehicleRef>TRAIN:1</VehicleRef>",
        "<VehicleRef>TRAIN:1</VehicleRef><Cancelled>true</Cancelled>",
      ),
    });
    const plan = await provider.planTrip({
      from: { lat: 46.948, lng: 7.438 },
      to: { lat: 46.758, lng: 7.629 },
      departureTime: "2025-02-03T14:45:00Z",
    });
    const legs = plan?.itineraries[0]?.legs ?? [];
    expect(legs.map((leg) => leg.cancelled === true)).toEqual([false, true]);
    expect(contributorsForField(nth(legs, 1), "cancelled").map((r) => r.sourceId)).toEqual([
      "opentransportdata-ch-ojp",
    ]);
  });

  it("cancels every stop of a journey whose OJP service is cancelled", async () => {
    const provider = await loadProvider();
    serveOjp({
      tripInfo: TRIP_INFO_RESPONSE_XML.replace(
        "</OnwardCall>\n          <Service>",
        "</OnwardCall>\n          <Service><Cancelled>true</Cancelled>",
      ),
    });
    const journey = await provider.getVehicleJourney("otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA");
    expect(journey?.stops.length).toBeGreaterThan(1);
    expect(journey?.stops.every((stop) => stop.canceled === true)).toBe(true);
  });

  it.each([
    ["service", "<Cancelled>false</Cancelled>"],
    ["service", ""],
    ["stop", ""],
  ])(
    "restores a cancelled %s when a fresh journey reports an ordinary call (%s)",
    async (kind, flag) => {
      const tripId = "otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA";
      const legs = [
        {
          tripId,
          from: { stopId: "otdch:ch:1:sloid:7000:5:10" },
          to: { stopId: "otdch:ch:1:sloid:7050:0:1" },
        },
      ];
      const response = {
        tripInfo:
          kind === "service"
            ? TRIP_INFO_RESPONSE_XML.replace("<Service>", "<Service><Cancelled>true</Cancelled>")
            : TRIP_INFO_RESPONSE_XML.replace(
                "<Text>Münsingen</Text></StopPointName>",
                "$&<NotServicedStop>true</NotServicedStop>",
              ),
      };
      serveOjp(response);
      const lookup = async () => {
        const provider = await loadProvider();
        return { [tripId]: (await provider.getVehicleJourney(tripId))?.stops };
      };
      const previous = captureTransitLegStops(legs, await lookup(), 1);
      expect(previous[0]?.stops.at(-1)?.canceled).toBe(true);
      response.tripInfo = TRIP_INFO_RESPONSE_XML.replace("<Service>", `<Service>${flag}`);
      const renewed = refreshTransitCaptures(previous, legs, await lookup(), 2);
      expect(renewed[0]?.stops.at(-1)?.canceled).toBe(false);
    },
  );

  it.each([
    ["missing service", TRIP_INFO_RESPONSE_XML.replace(/<Service>[\s\S]*?<\/Service>/, "")],
    ["another journey", TRIP_INFO_RESPONSE_XML.replace("ojp-92-12-_-j25-1-419-TA", "other")],
    [
      "another day",
      TRIP_INFO_RESPONSE_XML.replace("<OperatingDayRef>2025-02-03", "<OperatingDayRef>2025-02-04"),
    ],
    [
      "failed delivery",
      TRIP_INFO_RESPONSE_XML.replace("<OJPTripInfoDelivery>", "$&<siri:Status>false</siri:Status>"),
    ],
    ["no result", "<OJPTripInfoDelivery/>"],
  ])("does not renew the requested journey from a reply with %s", async (_, tripInfo) => {
    const provider = await loadProvider();
    serveOjp({ tripInfo });
    expect(
      await provider.getVehicleJourney("otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA"),
    ).toBeNull();
  });

  it("keeps the cancellation status unknown for an incomplete call", async () => {
    const provider = await loadProvider();
    serveOjp({
      tripInfo: TRIP_INFO_RESPONSE_XML.replace(/<ServiceArrival>[\s\S]*?<\/ServiceArrival>/g, ""),
    });
    const journey = await provider.getVehicleJourney("otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA");
    expect(journey?.stops.at(-1)?.canceled).toBeUndefined();
  });

  it.each([true, false])(
    "preserves an explicit NotServicedStop of %s for live guidance",
    async (skipped) => {
      const provider = await loadProvider();
      serveOjp({
        tripInfo: TRIP_INFO_RESPONSE_XML.replace(
          "<StopPointName><Text>Münsingen</Text></StopPointName>",
          `<StopPointName><Text>Münsingen</Text></StopPointName><NotServicedStop>${skipped}</NotServicedStop>`,
        ),
      });
      const journey = await provider.getVehicleJourney("otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA");
      expect(journey?.stops.map((stop) => [stop.name, stop.canceled])).toEqual([
        ["Bern", false],
        ["Münsingen", skipped],
        ["Thun", false],
      ]);
    },
  );
});

describe("Swiss stop board coalescing, bounded concurrency, and observed-route expiry", () => {
  function buildMultiEventStopXml(
    events: Array<{
      journeyRef: string;
      lineRef: string;
      shortName: string;
      destination: string;
      scheduledAt: string;
      occupancy?: string;
      operator?: string;
      onwardStopName?: string;
    }>,
    kind: "departure" | "arrival" = "departure",
  ): string {
    const timeTag = kind === "departure" ? "ServiceDeparture" : "ServiceArrival";
    const items = events
      .map(
        (event) => `
        <StopEventResult>
          <StopEvent>
            <ThisCall>
              <CallAtStop>
                <siri:StopPointRef>ch:1:sloid:7000:5:10</siri:StopPointRef>
                <StopPointName><Text>Bern</Text></StopPointName>
                <PlannedQuay>10</PlannedQuay>
                <Order>1</Order>
                <${timeTag}>
                  <TimetabledTime>${event.scheduledAt}</TimetabledTime>
                  ${event.occupancy ? `<Occupancy>${event.occupancy}</Occupancy>` : ""}
                </${timeTag}>
              </CallAtStop>
            </ThisCall>
            ${
              event.onwardStopName
                ? `<OnwardCall>
              <CallAtStop>
                <siri:StopPointRef>ch:1:sloid:7050:0:1</siri:StopPointRef>
                <StopPointName><Text>${event.onwardStopName}</Text></StopPointName>
                <Order>2</Order>
                <ServiceArrival><TimetabledTime>${event.scheduledAt}</TimetabledTime></ServiceArrival>
              </CallAtStop>
            </OnwardCall>`
                : ""
            }
            <Service>
              <OperatingDayRef>2025-02-03</OperatingDayRef>
              <JourneyRef>${event.journeyRef}</JourneyRef>
              <siri:LineRef>${event.lineRef}</siri:LineRef>
              <OperatorRef>${event.operator ?? "SBB"}</OperatorRef>
              <Mode><PtMode>rail</PtMode></Mode>
              <PublishedServiceName><Text>${event.shortName}</Text></PublishedServiceName>
              <OriginText><Text>Basel</Text></OriginText>
              <DestinationText><Text>${event.destination}</Text></DestinationText>
              ${event.occupancy ? `<Occupancy>${event.occupancy}</Occupancy>` : ""}
              <DatedTrainNumberRefGroup>
                <DatedTrainNumberRef>IC6-419</DatedTrainNumberRef>
                <OperatorRef>${event.operator ?? "SBB"}</OperatorRef>
                <OperatingDayRef>2025-02-03</OperatingDayRef>
              </DatedTrainNumberRefGroup>
            </Service>
          </StopEvent>
        </StopEventResult>`,
      )
      .join("");
    return `<?xml version="1.0" encoding="UTF-8"?>
<OJP xmlns="http://www.vdv.de/ojp" xmlns:siri="http://www.siri.org.uk/siri" version="2.0">
  <OJPResponse><siri:ServiceDelivery><OJPStopEventDelivery>${items}</OJPStopEventDelivery></siri:ServiceDelivery></OJPResponse>
</OJP>`;
  }

  async function hydrateRoutes(
    provider: Awaited<ReturnType<typeof loadProvider>>,
    count: number,
    shortLived?: number,
  ) {
    const cache = provider.testCache.cache;
    const get = vi.spyOn(cache, "get").mockImplementation(async (key) => {
      const index = Number(key.split(":").at(-1));
      return {
        route: { id: `otdch:fixture:${index}` },
        expiresAt: Date.now() + (index === shortLived ? 1 : 60_000),
        hintStopIds: [],
        operatorRefs: [],
        tripIds: [],
      };
    });
    try {
      for (let index = 0; index < count; index++) {
        await provider.getRoute(`otdch:fixture:${index}`);
      }
    } finally {
      get.mockRestore();
    }
  }

  it("removes later hydrated expired routes before evicting live routes on overflow", async () => {
    let now = Date.parse("2025-02-03T14:40:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const provider = await loadProvider();
    await hydrateRoutes(provider, 5_000, 4_999);
    now += 2;
    await provider.getRoutesForStop("otdch:8507000");
    expect(await provider.getRoute("otdch:fixture:0")).not.toBeNull();
    expect(await provider.getRoute("otdch:fixture:4999")).toBeNull();
  });

  it("retains A after B for A, B, A even when the shared read of B resolves last", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2025-02-03T14:40:00Z"));
    const xml = buildMultiEventStopXml(
      ["A", "B", "A"].map((lineRef, i) => ({
        journeyRef: `j-${i}`,
        lineRef,
        shortName: lineRef,
        destination: "Thun",
        scheduledAt: "2025-02-03T14:47:00Z",
      })),
    );
    const original = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      if (String(input) === OJP_ENDPOINT) return new Response(xml);
      if (!original) throw new Error("missing fixture");
      return original(input, init);
    });
    const shared = memoryCache();
    const provider = await loadProvider({}, { cache: shared });
    const read = shared.cache.get.bind(shared.cache);
    const get = vi.spyOn(shared.cache, "get").mockImplementation(async (key) => {
      const result = await read(key);
      if (key.endsWith(":B")) await new Promise((resolve) => setImmediate(resolve));
      return result;
    });
    await provider.getRoutesForStop("otdch:8507000");
    get.mockRestore();
    shared.store.clear();
    await hydrateRoutes(provider, 4_999);
    expect(await provider.getRoute("otdch:B")).toBeNull();
    expect(await provider.getRoute("otdch:A")).toMatchObject({ shortName: "A" });
  });

  it("skips a queued route write superseded by a concurrent board", async () => {
    const shared = memoryCache();
    const events = Array.from({ length: 9 }, (_, i) => ({
      journeyRef: `j-${i}`,
      lineRef: `line-${i}`,
      shortName: `R${i}`,
      destination: "Thun",
      scheduledAt: "2025-02-03T14:47:00Z",
    }));
    const original = fetchMock.getMockImplementation();
    let board = events;
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      if (String(input) === OJP_ENDPOINT) return new Response(buildMultiEventStopXml(board));
      if (!original) throw new Error("missing fixture");
      return original(input, init);
    });
    const hold = Promise.withResolvers<void>();
    const set = shared.cache.set.bind(shared.cache);
    let blocked = 0;
    vi.spyOn(shared.cache, "set").mockImplementation(async (key, value, ttl) => {
      if (key.includes(":observed:") && !key.endsWith(":line-8")) {
        blocked++;
        await hold.promise;
      }
      await set(key, value, ttl);
    });
    const provider = await loadProvider({}, { cache: shared });
    const first = provider.getRoutesForStop("otdch:8507000");
    try {
      await vi.waitFor(() => expect(blocked).toBe(8));
      board = events.slice(8);
      await provider.getRoutesForStop("otdch:8507100");
    } finally {
      hold.resolve();
      await first;
    }
    const route = [...shared.store.entries()].find(([key]) => key.endsWith(":line-8"));
    expect(route?.[1].value).toMatchObject({
      hintStopIds: expect.arrayContaining(["otdch:8507000", "otdch:8507100"]),
    });
  });

  it.each(["before", "during"])(
    "serializes operator archive downloads when cache fails %s board processing",
    async (timing) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.parse("2025-02-03T14:40:00Z"));
      const shared = memoryCache();
      if (timing === "before") shared.invalidate(false);
      const xml = buildMultiEventStopXml(
        ["SBB", "BLS"].map((operator) => ({
          journeyRef: operator,
          lineRef: operator,
          shortName: operator,
          operator,
          destination: "Thun",
          scheduledAt: "2025-02-03T14:47:00Z",
        })),
      );
      const original = fetchMock.getMockImplementation();
      let active = 0;
      let peak = 0;
      let downloads = 0;
      fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
        if (!original) throw new Error("missing fixture");
        if (String(input) === OJP_ENDPOINT) return new Response(xml);
        if (String(input) === GO_REALTIME_URL) {
          return new Response(
            `${GO_REALTIME_CSV}\nch:1:sboid:100002;BLS;BLS;85:12:00;realtime;;;true;`,
          );
        }
        if (String(input) !== OCCUPANCY_FORECAST_JSON_PERMALINK) return original(input, init);
        downloads++;
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return original(input, init);
      });
      let invalidated = false;
      const provider = await loadProvider(
        {},
        {
          cache: shared,
          isSourceAllowed: async (id) => {
            if (
              timing === "during" &&
              !invalidated &&
              id === "opentransportdata-ch-occupancy-forecast"
            ) {
              shared.invalidate(false);
              invalidated = true;
            }
            return true;
          },
        },
      );
      const departures = await provider.getDepartures("otdch:8507000", 30);
      expect(departures.map((entry) => entry.serviceInfo?.operatorOrganisationNumber)).toEqual([
        "11",
        "12",
      ]);
      expect(downloads).toBe(2);
      expect(peak).toBe(1);
    },
  );

  it("coalesces duplicate routes per board into one shared write, skips past-cutoff occupancy, and preserves OJP order", async () => {
    const baseNow = Date.parse("2025-02-03T14:40:00Z");
    vi.spyOn(Date, "now").mockReturnValue(baseNow);

    const shared = memoryCache();
    let observedWrites = 0;
    const origCaptureWriter = shared.cache.captureWriter?.bind(shared.cache);
    vi.spyOn(shared.cache, "captureWriter").mockImplementation(async () => {
      const writer = await origCaptureWriter?.();
      return {
        async set(key, value, ttl) {
          if (key.includes(":observed:")) observedWrites += 1;
          await writer?.set(key, value, ttl);
        },
      };
    });

    const xml = buildMultiEventStopXml([
      {
        journeyRef: "j-1",
        lineRef: "ojp:91006:H",
        shortName: "IC6",
        destination: "Thun",
        scheduledAt: "2025-02-03T14:47:00Z",
      },
      {
        journeyRef: "j-2",
        lineRef: "ojp:91006:H",
        shortName: "IC6",
        destination: "Brig",
        scheduledAt: "2025-02-03T14:52:00Z",
        occupancy: "standingAvailable",
      },
      {
        journeyRef: "j-3",
        lineRef: "ojp:91008:H",
        shortName: "IC8",
        destination: "Zürich",
        scheduledAt: "2025-02-03T14:55:00Z",
      },
      {
        // Past the 30-minute cutoff: must be excluded without resolving occupancy or observing route.
        journeyRef: "j-past",
        lineRef: "ojp:91999:H",
        shortName: "IC99",
        destination: "Geneva",
        scheduledAt: "2025-02-03T16:30:00Z",
      },
    ]);

    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      if (
        String(input) === OJP_ENDPOINT &&
        String(init?.body ?? "").includes("OJPStopEventRequest")
      ) {
        return new Response(xml, { status: 200 });
      }
      if (!defaultImpl) throw new Error("missing fixture");
      return defaultImpl(input, init);
    });

    const provider = await loadProvider({}, { cache: shared });
    const departures = await provider.getDepartures("otdch:8507000", 30);

    expect(departures.map((d) => d.tripId)).toEqual([
      "otdch:2025-02-03|j-1",
      "otdch:2025-02-03|j-2",
      "otdch:2025-02-03|j-3",
    ]);
    // j-1 and j-3 received occupancy forecast; j-2 kept OJP occupancy.
    expect(departures.map((d) => d.occupancy)).toEqual(["high", "medium", "high"]);
    // 3 in-cutoff events share 2 distinct routes, so only 2 shared cache writes occur.
    expect(observedWrites).toBe(2);
    // Past-cutoff route was not observed.
    expect(await provider.getRoute("otdch:ojp:91999:H")).toBeNull();
    // Duplicate route coalesced both tripIds in exact OJP order.
    const ic6Entry = [...shared.store.entries()].find(([key]) => key.endsWith(":ojp:91006:H"));
    expect((ic6Entry?.[1].value as { tripIds: string[] }).tripIds).toEqual([
      "otdch:2025-02-03|j-1",
      "otdch:2025-02-03|j-2",
    ]);
  });

  it("coalesces getRoutesForStop keeping the last non-empty stop sequence and lazily expires observed routes", async () => {
    let now = Date.parse("2025-02-03T14:40:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const shared = memoryCache();
    const xml = buildMultiEventStopXml([
      {
        journeyRef: "j-a",
        lineRef: "ojp:91006:H",
        shortName: "IC6",
        destination: "Thun",
        scheduledAt: "2025-02-03T14:47:00Z",
        onwardStopName: "Münsingen",
      },
      {
        journeyRef: "j-b",
        lineRef: "ojp:91006:H",
        shortName: "IC6",
        destination: "Spiez",
        scheduledAt: "2025-02-03T14:57:00Z",
        onwardStopName: "Thun",
      },
    ]);

    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      if (
        String(input) === OJP_ENDPOINT &&
        String(init?.body ?? "").includes("OJPStopEventRequest")
      ) {
        return new Response(xml, { status: 200 });
      }
      if (!defaultImpl) throw new Error("missing fixture");
      return defaultImpl(input, init);
    });

    const provider = await loadProvider({}, { cache: shared });
    const routes = await provider.getRoutesForStop("otdch:8507000");
    expect(routes).toHaveLength(1);
    expect(routes[0]?.longName).toBe("Spiez");

    const stops = await provider.getRouteStops("otdch:ojp:91006:H");
    expect(stops.map((s) => s.name)).toEqual(["Bern", "Thun"]);

    // Sweep immediately before expiry, then cross the TTL within the sweep interval.
    now += 24 * 60 * 60 * 1000 - 1;
    expect(await provider.getRoute("otdch:ojp:91006:H")).not.toBeNull();
    now += 2;
    expect(await provider.getRoute("otdch:ojp:91006:H")).toBeNull();
  });

  it("handles arrivals concurrently while preserving order and cutoff filtering", async () => {
    const baseNow = Date.parse("2025-02-03T14:40:00Z");
    vi.spyOn(Date, "now").mockReturnValue(baseNow);

    const xml = buildMultiEventStopXml(
      [
        {
          journeyRef: "arr-1",
          lineRef: "ojp:91006:H",
          shortName: "IC6",
          destination: "Thun",
          scheduledAt: "2025-02-03T14:46:00Z",
        },
        {
          journeyRef: "arr-2",
          lineRef: "ojp:91006:H",
          shortName: "IC6",
          destination: "Thun",
          scheduledAt: "2025-02-03T15:46:00Z",
        },
      ],
      "arrival",
    );

    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      if (
        String(input) === OJP_ENDPOINT &&
        String(init?.body ?? "").includes("OJPStopEventRequest")
      ) {
        return new Response(xml, { status: 200 });
      }
      if (!defaultImpl) throw new Error("missing fixture");
      return defaultImpl(input, init);
    });

    const provider = await loadProvider();
    const arrivals = await provider.getArrivals("otdch:8507000", 30);
    expect(arrivals).toHaveLength(1);
    expect(arrivals[0]?.tripId).toBe("otdch:2025-02-03|arr-1");
    expect(arrivals[0]?.headsign).toBe("Basel");
  });

  it("coalesces repeated timed-leg routes in planTrip into one shared cache write per distinct route", async () => {
    const shared = memoryCache();
    let observedWrites = 0;
    const origCaptureWriter = shared.cache.captureWriter?.bind(shared.cache);
    vi.spyOn(shared.cache, "captureWriter").mockImplementation(async () => {
      const writer = await origCaptureWriter?.();
      return {
        async set(key, value, ttl) {
          if (key.includes(":observed:")) observedWrites += 1;
          await writer?.set(key, value, ttl);
        },
      };
    });

    const twoTripsSameRoute = TRIP_RESPONSE_XML.replace(
      "</OJPTripDelivery>",
      `${
        TRIP_RESPONSE_XML.match(/<TripResult>[\s\S]*?<\/TripResult>/)?.[0]?.replace(
          "ojp-92-12-_-j25-1-419-TA",
          "ojp-92-12-_-j25-1-420-TA",
        ) ?? ""
      }</OJPTripDelivery>`,
    );

    const defaultImpl = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      if (String(input) === OJP_ENDPOINT && String(init?.body ?? "").includes("OJPTripRequest")) {
        return new Response(twoTripsSameRoute, { status: 200 });
      }
      if (!defaultImpl) throw new Error("missing fixture");
      return defaultImpl(input, init);
    });

    const provider = await loadProvider({}, { cache: shared });
    const plan = await provider.planTrip({
      from: { lat: 46.948, lng: 7.438 },
      to: { lat: 46.758, lng: 7.629 },
      departureTime: "2025-02-03T14:45:00Z",
    });
    expect(plan?.itineraries).toHaveLength(2);
    expect(observedWrites).toBe(1);
    const entry = [...shared.store.entries()].find(([key]) => key.endsWith(":ojp:91006:H"));
    expect((entry?.[1].value as { tripIds: string[] }).tripIds).toEqual([
      "otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA",
      "otdch:2025-02-03|ojp-92-12-_-j25-1-420-TA",
    ]);
  });
});
