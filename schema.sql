-- قاعدة بيانات نظام عمليات قسم التجليد
-- السيرفر بيعمل الجداول لحاله أول ما يشتغل، وهاد الملف للمرجع أو للتركيب اليدوي.

CREATE DATABASE IF NOT EXISTS binding_ops CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE binding_ops;

CREATE TABLE IF NOT EXISTS users (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  username      VARCHAR(50)  NOT NULL UNIQUE,
  full_name     VARCHAR(100) NOT NULL,
  password_hash VARCHAR(100) NOT NULL,
  role          ENUM('admin','supervisor') NOT NULL DEFAULT 'supervisor',
  active        TINYINT(1)   NOT NULL DEFAULT 1,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS operations (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  user_id    INT          NOT NULL,
  work_order VARCHAR(30)  NOT NULL DEFAULT '',
  op_date    DATE         NULL,                 -- تاريخ العملية (القديمة فاضية = تاريخ الإضافة)
  dept       VARCHAR(30)  NOT NULL,
  name       VARCHAR(150) NOT NULL,
  product    VARCHAR(150) NOT NULL DEFAULT '',
  unit       VARCHAR(20)  NOT NULL,
  pieces     VARCHAR(20)  NOT NULL DEFAULT '',     -- للأكياس: قطعة / قطعتين
  reinf      VARCHAR(30)  NOT NULL DEFAULT '',
  handle     VARCHAR(30)  NOT NULL DEFAULT '',
  bottom     VARCHAR(30)  NOT NULL DEFAULT '',
  size       VARCHAR(30)  NOT NULL DEFAULT '',
  mode       VARCHAR(30)  NOT NULL DEFAULT '',
  team_output DECIMAL(10,2) NOT NULL DEFAULT 0, -- إنتاج كل العمال بالساعة (المدخل بيكتبه)
  rate       DECIMAL(10,2) NOT NULL,            -- إنتاج العامل الواحد بالساعة = team_output ÷ workers (النظام بيحسبه)
  workers    INT          NOT NULL DEFAULT 1,
  src        VARCHAR(30)  NOT NULL DEFAULT '',
  notes      TEXT,
  created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX (user_id),
  INDEX (dept),
  INDEX (work_order),
  CONSTRAINT fk_ops_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- جديد: سجل الإنتاج اليومي (السيرفر بيعمله لحاله، وما بيلمس الجداول الموجودة)
CREATE TABLE IF NOT EXISTS production_log (
  id         INT AUTO_INCREMENT PRIMARY KEY,
  user_id    INT           NOT NULL,              -- مين سجّله
  op_id      INT           NULL,                  -- المرحلة من جدول operations (بدون ربط إجباري، عشان حذف العمليات يضل شغّال)
  work_date  DATE          NOT NULL,
  dept       VARCHAR(30)   NOT NULL,              -- نسخة من بيانات المرحلة وقت التسجيل
  work_order VARCHAR(30)   NOT NULL DEFAULT '',
  name       VARCHAR(150)  NOT NULL,
  unit       VARCHAR(20)   NOT NULL DEFAULT '',
  qty        DECIMAL(12,2) NOT NULL,              -- الكمية اللي انعملت
  workers    INT           NOT NULL,
  hours      DECIMAL(5,2)  NOT NULL,              -- الساعات اللي اشتغلوها على المرحلة
  ppu        DECIMAL(10,4) NOT NULL,              -- نقاط الوحدة وقت التسجيل
  notes      TEXT,
  created_at TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX (work_date), INDEX (dept), INDEX (op_id), INDEX (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
