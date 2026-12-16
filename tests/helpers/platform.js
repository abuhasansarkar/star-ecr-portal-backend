import {executeQuery} from "../../src/config/db.js";
// Only call with the address of an account created by the current disposable test.
export async function provisionTestStaff(email,role){
  const result=await executeQuery(`WITH staff AS (
    UPDATE "user" SET "twoFactorEnabled"=true WHERE email=$1 AND role='admin' RETURNING id)
    INSERT INTO platform_members(user_id,role) SELECT id,$2 FROM staff RETURNING user_id`,[email,role]);
  if(!result.rowCount)throw Error("Missing test admin");
}
