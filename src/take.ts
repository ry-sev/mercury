import { type Camera, type FlightTake, flightCameraAt, makeFlightTake } from "@/shot.ts";
import { type TowerTake, makeTowerTake, towerCameraAt } from "@/tower.ts";

/**
 * The two pieces share one engine. "flight" is Mercury itself, seen from the
 * helicopter; "tower" is its companion, seen from beside an office tower.
 * A take says which it belongs to, and is plain data, so it can be handed to
 * the background thread that builds its city.
 */
export type Take = FlightTake | TowerTake;
export type Piece = Take["piece"];

export function makeTake(piece: Piece, index: number): Take {
  return piece === "tower" ? makeTowerTake(index) : makeFlightTake(index);
}

export function cameraAt(take: Take, t: number): Camera {
  return take.piece === "tower" ? towerCameraAt(take, t) : flightCameraAt(take, t);
}
