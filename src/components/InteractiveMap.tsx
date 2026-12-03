import React, { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { GeneratedAddress, MapTileSource } from "../types";

export interface DeviceMapPin {
  serial: string;
  label: string;
  shortTag: string;
  lat: number;
  lng: number;
  address: string;
  active: boolean;
}

interface InteractiveMapProps {
  tileSource: MapTileSource;
  shape: "circle" | "bbox";
  centerLat: number;
  centerLng: number;
  radiusKm: number;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  /** Incrementing nonce triggers smooth flyTo / fitBounds on search or region switch */
  focusNonce: number;
  /** When true (in bbox mode), two clicks on the map define the rectangle corners */
  drawBboxActive: boolean;
  candidates: GeneratedAddress[];
  devicePins: DeviceMapPin[];
  height: number;
  onPickCenter: (lat: number, lng: number) => void;
  onDrawBboxComplete: (minLat: number, maxLat: number, minLng: number, maxLng: number) => void;
}

function makeBadgeIcon(text: string, cls: string) {
  return L.divIcon({
    className: "mh-map-pin-wrap",
    html: `<div class="mh-map-pin ${cls}">${text}</div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export const InteractiveMap: React.FC<InteractiveMapProps> = ({
  tileSource,
  shape,
  centerLat,
  centerLng,
  radiusKm,
  minLat,
  maxLat,
  minLng,
  maxLng,
  focusNonce,
  drawBboxActive,
  candidates,
  devicePins,
  height,
  onPickCenter,
  onDrawBboxComplete,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileGroupRef = useRef<L.LayerGroup | null>(null);
  const overlayGroupRef = useRef<L.LayerGroup | null>(null);
  const bboxFirstCornerRef = useRef<L.LatLng | null>(null);
  const bboxPreviewRef = useRef<L.Rectangle | null>(null);

  // Keep latest callbacks in refs so Leaflet event handlers never go stale
  const callbacksRef = useRef({
    drawBboxActive,
    onPickCenter,
    onDrawBboxComplete,
  });
  callbacksRef.current = { drawBboxActive, onPickCenter, onDrawBboxComplete };

  // 1. Initialize Leaflet map once
  useEffect(() => {
    const el = containerRef.current;
    if (!el || mapRef.current) return;

    const map = L.map(el, {
      center: [centerLat, centerLng],
      zoom: 13,
      zoomControl: true,
      attributionControl: false,
    });

    const tileGroup = L.layerGroup().addTo(map);
    const overlayGroup = L.layerGroup().addTo(map);

    map.on("click", (ev: L.LeafletMouseEvent) => {
      const { lat, lng } = ev.latlng;
      const rLat = Number(lat.toFixed(6));
      const rLng = Number(lng.toFixed(6));

      if (callbacksRef.current.drawBboxActive) {
        if (!bboxFirstCornerRef.current) {
          bboxFirstCornerRef.current = ev.latlng;
          if (bboxPreviewRef.current) {
            bboxPreviewRef.current.remove();
            bboxPreviewRef.current = null;
          }
          bboxPreviewRef.current = L.rectangle(L.latLngBounds(ev.latlng, ev.latlng), {
            color: "#f59e0b",
            weight: 2,
            dashArray: "5 5",
            fillOpacity: 0.14,
          }).addTo(map);
        } else {
          const c1 = bboxFirstCornerRef.current;
          bboxFirstCornerRef.current = null;
          if (bboxPreviewRef.current) {
            bboxPreviewRef.current.remove();
            bboxPreviewRef.current = null;
          }
          const loLat = Number(Math.min(c1.lat, lat).toFixed(6));
          const hiLat = Number(Math.max(c1.lat, lat).toFixed(6));
          const loLng = Number(Math.min(c1.lng, lng).toFixed(6));
          const hiLng = Number(Math.max(c1.lng, lng).toFixed(6));
          callbacksRef.current.onDrawBboxComplete(loLat, hiLat, loLng, hiLng);
        }
        return;
      }

      callbacksRef.current.onPickCenter(rLat, rLng);
    });

    map.on("mousemove", (ev: L.LeafletMouseEvent) => {
      if (callbacksRef.current.drawBboxActive && bboxFirstCornerRef.current && bboxPreviewRef.current) {
        bboxPreviewRef.current.setBounds(L.latLngBounds(bboxFirstCornerRef.current, ev.latlng));
      }
    });

    mapRef.current = map;
    tileGroupRef.current = tileGroup;
    overlayGroupRef.current = overlayGroup;

    return () => {
      map.remove();
      mapRef.current = null;
      tileGroupRef.current = null;
      overlayGroupRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reset pending bbox draw if mode toggled off
  useEffect(() => {
    if (!drawBboxActive) {
      bboxFirstCornerRef.current = null;
      if (bboxPreviewRef.current) {
        bboxPreviewRef.current.remove();
        bboxPreviewRef.current = null;
      }
    }
  }, [drawBboxActive]);

  // Resize map smoothly when container height changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const t = window.setTimeout(() => map.invalidateSize(), 60);
    return () => clearTimeout(t);
  }, [height]);

  // 2. Switch tile layers (Amap vector / Amap satellite / OpenStreetMap)
  useEffect(() => {
    const group = tileGroupRef.current;
    if (!group) return;
    group.clearLayers();

    if (tileSource === "amap") {
      L.tileLayer(
        "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
        { subdomains: ["1", "2", "3", "4"], maxZoom: 18 }
      ).addTo(group);
    } else if (tileSource === "amap_sat") {
      L.tileLayer("https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}", {
        subdomains: ["1", "2", "3", "4"],
        maxZoom: 18,
      }).addTo(group);
      L.tileLayer("https://webst0{s}.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}", {
        subdomains: ["1", "2", "3", "4"],
        maxZoom: 18,
        opacity: 0.85,
      }).addTo(group);
    } else {
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
      }).addTo(group);
    }
  }, [tileSource]);

  // 3. Render range overlay + center pin + candidate markers + device pins
  useEffect(() => {
    const group = overlayGroupRef.current;
    if (!group) return;
    group.clearLayers();

    if (shape === "circle") {
      L.circle([centerLat, centerLng], {
        radius: Math.max(50, radiusKm * 1000),
        color: "#38bdf8",
        weight: 2,
        fillColor: "#38bdf8",
        fillOpacity: 0.12,
      }).addTo(group);
    } else {
      const bounds: L.LatLngBoundsExpression = [
        [Math.min(minLat, maxLat), Math.min(minLng, maxLng)],
        [Math.max(minLat, maxLat), Math.max(minLng, maxLng)],
      ];
      L.rectangle(bounds, {
        color: "#38bdf8",
        weight: 2,
        fillColor: "#38bdf8",
        fillOpacity: 0.12,
      }).addTo(group);
    }

    // Draggable center marker
    const centerMarker = L.marker([centerLat, centerLng], {
      icon: makeBadgeIcon("中", "pin-center"),
      draggable: true,
      zIndexOffset: 500,
    }).addTo(group);
    centerMarker.bindTooltip(
      `范围中心 (${centerLat.toFixed(5)}, ${centerLng.toFixed(5)}) · 可拖动`,
      { direction: "top", offset: [0, -10] }
    );
    centerMarker.on("dragend", () => {
      const p = centerMarker.getLatLng();
      callbacksRef.current.onPickCenter(Number(p.lat.toFixed(6)), Number(p.lng.toFixed(6)));
    });

    // Candidate generated points
    candidates.forEach((c, idx) => {
      const m = L.marker([c.lat, c.lng], {
        icon: makeBadgeIcon(String(idx + 1), "pin-cand"),
        zIndexOffset: 200,
      }).addTo(group);
      m.bindPopup(
        `<div style="font-size:12px;line-height:1.5">
          <strong>#${idx + 1} ${escapeHtml(c.name)}</strong><br/>
          <span>${escapeHtml(c.address)}</span><br/>
          <code>${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}</code> (${c.distanceKm} km)
        </div>`
      );
    });

    // Assigned / Active device pins
    devicePins.forEach((p) => {
      const m = L.marker([p.lat, p.lng], {
        icon: makeBadgeIcon(p.shortTag, p.active ? "pin-dev-active" : "pin-dev"),
        zIndexOffset: 350,
      }).addTo(group);
      m.bindPopup(
        `<div style="font-size:12px;line-height:1.5">
          <strong>${escapeHtml(p.label)}</strong> (${p.active ? "模拟定位中" : "已分配未启用"})<br/>
          <span>${escapeHtml(p.address || "自定义坐标")}</span><br/>
          <code>${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}</code>
        </div>`
      );
    });
  }, [shape, centerLat, centerLng, radiusKm, minLat, maxLat, minLng, maxLng, candidates, devicePins]);

  // 4. Smoothly focus / fit map when search result, city, or saved region is selected
  useEffect(() => {
    const map = mapRef.current;
    if (!map || focusNonce === 0) return;

    if (shape === "bbox") {
      const bounds = L.latLngBounds(
        [Math.min(minLat, maxLat), Math.min(minLng, maxLng)],
        [Math.max(minLat, maxLat), Math.max(minLng, maxLng)]
      );
      map.fitBounds(bounds, { padding: [28, 28], maxZoom: 16 });
    } else {
      // Fit the circle cleanly in viewport
      const dLat = (radiusKm * 1.15) / 111.32;
      const cosLat = Math.max(0.15, Math.cos((centerLat * Math.PI) / 180));
      const dLng = (radiusKm * 1.15) / (111.32 * cosLat);
      const bounds = L.latLngBounds(
        [centerLat - dLat, centerLng - dLng],
        [centerLat + dLat, centerLng + dLng]
      );
      map.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNonce]);

  return (
    <div style={{ position: "relative", width: "100%", height }}>
      <div
        ref={containerRef}
        style={{
          width: "100%",
          height: "100%",
          borderRadius: 8,
          overflow: "hidden",
          border: "1px solid var(--border)",
          cursor: drawBboxActive ? "crosshair" : "grab",
        }}
      />
      {drawBboxActive && (
        <div className="map-hint-banner">
          🖱️ 框选矩形模式：请在地图上依次点击「左上角」和「右下角」两点划定范围
        </div>
      )}
    </div>
  );
};
