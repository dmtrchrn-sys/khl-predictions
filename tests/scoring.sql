-- Optional read-only check for the existing KHL database.
-- One row per case. All ok values must be true.
with cases(h,a,method,rh,ra,finish,expected) as (values
  (3,2,'ot',3,2,'so',10),
  (3,2,'reg',3,2,'ot',8),
  (4,1,'reg',3,1,'reg',6),
  (2,0,'reg',3,1,'reg',5),
  (4,1,'reg',3,1,'ot',5),
  (4,3,'reg',2,1,'ot',4),
  (4,2,'reg',3,0,'reg',4),
  (3,1,'reg',3,0,'so',5),
  (3,0,'reg',3,2,'so',4),
  (5,1,'reg',3,2,'ot',3),
  (1,2,'ot',3,2,'so',1),
  (1,2,'reg',3,2,'ot',0)
), results as (
  select *, public.calculate_points(h,a,method,rh,ra,finish) as actual from cases
)
select *, actual is not distinct from expected as ok from results order by expected desc;
