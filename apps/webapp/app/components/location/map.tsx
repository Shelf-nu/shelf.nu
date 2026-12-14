/**
 * Location map
 *
 * Renders a MapTiler map with a marker at the given coordinates. The map needs
 * `MAPTILER_TOKEN`; an instance without one shows no map at all.
 *
 * @see {@link file://./scan-details.tsx}
 */
import { Map, Marker } from "pigeon-maps";
// @ts-ignore - Using direct CJS import to fix production build ESM issue
import { maptiler } from "pigeon-maps/lib/providers.cjs.js";
import { ClientOnly } from "remix-utils/client-only";
import { MAPTILER_TOKEN } from "~/utils/env";

const mapProvider = MAPTILER_TOKEN ? maptiler(MAPTILER_TOKEN, "streets") : null;

/**
 * A 240px high map centered on the coordinates, or nothing when no MapTiler
 * token is configured.
 *
 * @param props.latitude - Marker and center latitude
 * @param props.longitude - Marker and center longitude
 */
export const ShelfMap = ({
  latitude,
  longitude,
}: {
  latitude: number;
  longitude: number;
}) => {
  if (!mapProvider) return null;
  return (
    <ClientOnly>
      {() => (
        <div
          style={{
            width: "100%",
            height: "240px",
            borderTopLeftRadius: "6px",
            borderTopRightRadius: "6px",
            overflow: "hidden",
          }}
        >
          <Map
            height={240}
            center={[latitude, longitude]}
            zoom={15}
            provider={mapProvider}
          >
            <Marker anchor={[latitude, longitude]} width={30}>
              <img
                src="/static/images/map-marker.png"
                width={30}
                alt="Map marker"
              />
            </Marker>
          </Map>
        </div>
      )}
    </ClientOnly>
  );
};
