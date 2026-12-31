-- Past flights and flight edits used to leave the airplane's current Hobbs and tach unchanged.
-- Raise each airplane to the highest Hobbs-in and tach-in already saved on its flight logs.
-- A meter that is already higher stays. Running this again changes nothing.
UPDATE aircraft
SET hobbs = (
  SELECT MAX(f.hobbs_in)
  FROM flight_logs f
  WHERE f.aircraft_id = aircraft.id
)
WHERE EXISTS (
  SELECT 1
  FROM flight_logs f
  WHERE f.aircraft_id = aircraft.id
    AND f.hobbs_in IS NOT NULL
)
AND (
  hobbs IS NULL
  OR hobbs < (
    SELECT MAX(f.hobbs_in)
    FROM flight_logs f
    WHERE f.aircraft_id = aircraft.id
  )
);

UPDATE aircraft
SET tach = (
  SELECT MAX(f.tach_in)
  FROM flight_logs f
  WHERE f.aircraft_id = aircraft.id
    AND f.tach_in IS NOT NULL
)
WHERE EXISTS (
  SELECT 1
  FROM flight_logs f
  WHERE f.aircraft_id = aircraft.id
    AND f.tach_in IS NOT NULL
)
AND (
  tach IS NULL
  OR tach < (
    SELECT MAX(f.tach_in)
    FROM flight_logs f
    WHERE f.aircraft_id = aircraft.id
      AND f.tach_in IS NOT NULL
  )
);
