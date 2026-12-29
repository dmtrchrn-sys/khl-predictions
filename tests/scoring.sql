-- Read-only scoring checks. All cases must return ok = true.
with cases(h,a,method,rh,ra,finish,expected) as (values
  (3,2,'ot',3,2,'so',10),
  (3,2,'reg',3,2,'ot',8),
  (4,1,'reg',3,1,'reg',6),
  (4,1,'reg',3,1,'ot',5),
  (2,0,'reg',3,1,'reg',5),
  (4,1,'reg',3,0,'reg',5),
  (3,2,'ot',3,0,'reg',4),
  (3,2,'reg',3,0,'reg',5),
  (3,4,'ot',2,5,'reg',4),
  (3,4,'reg',2,5,'reg',5),
  (1,2,'ot',0,3,'reg',4),
  (4,3,'reg',2,1,'ot',4),
  (4,3,'reg',2,1,'reg',5),
  (3,0,'reg',3,2,'so',4),
  (5,1,'reg',3,2,'ot',3),
  (5,1,'reg',3,2,'reg',4),
  (1,2,'ot',3,2,'so',1),
  (1,2,'reg',3,2,'ot',0),
  (1,3,'reg',2,3,'reg',6),
  (2,3,'so',2,3,'ot',10)
), results as (
  select *, public.calculate_points(h,a,method,rh,ra,finish) as actual from cases
)
select *, actual is not distinct from expected as ok from results order by expected desc;
