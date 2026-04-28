sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageToast",
  "sap/m/MessageBox"
], function (Controller, JSONModel, MessageToast, MessageBox) {
  "use strict";

  var POLL_INTERVAL_MS = 3000;
  var POLL_MAX_RETRIES = 100; // 100 × 3s = 5 min
  var _taskIdCounter = 0;

  return Controller.extend("docai.controller.Main", {

    onInit: function () {
      this._selectedFile = null;

      var oModel = new JSONModel({
        schemas: [],
        filteredSchemas: [],
        templates: [],
        schemaId: "",
        templateId: "",
        documentType: "custom",
        vendorName: "",
        vendorCount: 0,
        fileSelected: false,
        isExcel: false,
        normalizing: false,
        aiMatching: false,
        aiPromptText: "",
        aiResultText: "",
        taskCount: 0
      });
      this.getView().setModel(oModel, "viewModel");

      this._loadSchemas();
    },

    onAfterRendering: function () {
      this._updateVendorCount();
      this._setupDragDrop();
    },

    _setupDragDrop: function () {
      var that = this;
      var dropArea = document.getElementById("dropArea");
      if (!dropArea || dropArea._dndSetup) return;
      dropArea._dndSetup = true;

      ["dragenter", "dragover"].forEach(function (evt) {
        dropArea.addEventListener(evt, function (e) {
          e.preventDefault();
          e.stopPropagation();
          dropArea.style.borderColor = "#0854a0";
          dropArea.style.backgroundColor = "#e8f0fe";
          dropArea.textContent = "鬆開以上傳文件";
        });
      });

      ["dragleave", "drop"].forEach(function (evt) {
        dropArea.addEventListener(evt, function (e) {
          e.preventDefault();
          e.stopPropagation();
          dropArea.style.borderColor = "#bbb";
          dropArea.style.backgroundColor = "";
          dropArea.textContent = "將文件拖拽到此處上傳";
        });
      });

      dropArea.addEventListener("drop", function (e) {
        var files = e.dataTransfer.files;
        if (files.length === 0) return;
        if (files.length === 1) {
          // Single file — original flow
          that._selectedFile = files[0];
          var isExcel = /\.(xlsx|xls)$/i.test(files[0].name);
          var vm = that.getView().getModel("viewModel");
          vm.setProperty("/fileSelected", true);
          vm.setProperty("/isExcel", isExcel);
          if (isExcel) vm.setProperty("/templateId", "");
          var uploader = that.byId("fileUploader");
          if (uploader) uploader.setValue(files[0].name);
          that._autoSelectByFileName(files[0].name);
          MessageToast.show("已選擇: " + files[0].name);
        } else {
          // Multiple files — batch flow
          var fileArray = [];
          for (var i = 0; i < files.length; i++) fileArray.push(files[i]);
          that._matchMultipleFiles(fileArray);
        }
      });
    },

    onExit: function () {
      // Stop all running task timers
      var taskModel = this.getOwnerComponent().getModel("taskModel");
      var tasks = taskModel.getProperty("/tasks") || [];
      tasks.forEach(function (t) {
        if (t._pollTimer) clearInterval(t._pollTimer);
        if (t._elapsedTimer) clearInterval(t._elapsedTimer);
      });
    },

    // ── Load Schemas and Templates from backend ───────────────────────────────
    _loadSchemas: function () {
      var vm = this.getView().getModel("viewModel");
      var that = this;
      fetch("/api/schemas")
        .then(function (res) { return res.json(); })
        .then(function (schemas) {
          vm.setProperty("/schemas", schemas);
          that._filterSchemas();
        })
        .catch(function () {
          MessageToast.show("Failed to load schemas");
        });

      fetch("/api/templates")
        .then(function (res) { return res.json(); })
        .then(function (templates) {
          var options = [{ id: "", text: "-- 不使用 Template --" }];
          (templates || []).forEach(function (t) {
            options.push({ id: t.id, text: t.name + " (" + t.schemaName + ")" });
          });
          vm.setProperty("/templates", templates || []);
          vm.setProperty("/templateOptions", options);
        })
        .catch(function () { /* templates are optional */ });
    },

    _filterSchemas: function () {
      var vm = this.getView().getModel("viewModel");
      var docType = vm.getProperty("/documentType");
      var all = vm.getProperty("/schemas") || [];
      var filtered = all.filter(function (s) { return s.documentType === docType; });
      vm.setProperty("/filteredSchemas", filtered);
      var firstId = filtered.length > 0 ? filtered[0].id : "";
      vm.setProperty("/schemaId", firstId);
      this._autoSelectTemplate(firstId);
    },

    _autoSelectTemplate: function (schemaId) {
      var vm = this.getView().getModel("viewModel");
      var templates = vm.getProperty("/templates") || [];
      var match = templates.find(function (t) { return t.schemaId === schemaId; });
      vm.setProperty("/templateId", match ? match.id : "");
    },

    onDocTypeChange: function () {
      this._filterSchemas();
    },

    // ── AI Core filename matching ─────────────────────────────────────────────

    _fileTypeSuffix: function (fileName) {
      var lower = (fileName || "").toLowerCase();
      if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) return "(Excel)";
      if (lower.endsWith(".pdf")) return "(PDF)";
      if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".tiff") || lower.endsWith(".tif")) return "(Image)";
      return "";
    },

    _autoSelectByFileName: function (fileName) {
      if (!fileName) return;
      var vm = this.getView().getModel("viewModel");
      var that = this;

      var nameWithoutExt = fileName.replace(/\.[^.]+$/, "");
      var quickVendor = nameWithoutExt
        .replace(/\(pdf[^)]*\)/gi, "")
        .replace(/\(Buyer[^)]*\)/gi, "")
        .replace(/\(excel[^)]*\)/gi, "")
        .replace(/\s+$/, "")
        .trim();
      var suffix = this._fileTypeSuffix(fileName);
      if (quickVendor) {
        vm.setProperty("/vendorName", quickVendor + suffix);
      }

      var customSchemas = (vm.getProperty("/schemas") || []).filter(function (s) {
        return s.documentType === "custom";
      });
      var templates = vm.getProperty("/templates") || [];

      vm.setProperty("/aiMatching", true);
      vm.setProperty("/aiResultText", "");
      MessageToast.show("AI 正在自動匹配文件類型…");

      var requestBody = {
        fileName: fileName,
        schemas: customSchemas.map(function (s) {
          return { id: s.id, name: s.name, description: s.description || "" };
        }),
        templates: templates.map(function (t) {
          return { id: t.id, name: t.name, schemaId: t.schemaId, schemaName: t.schemaName || "" };
        })
      };

      var schemaDesc = customSchemas.map(function (s) {
        return s.name + (s.description ? "(" + s.description + ")" : "");
      }).join("; ");
      var tplDesc = templates.map(function (t) {
        return t.name + (t.schemaName ? "→" + t.schemaName : "");
      }).join("; ");
      vm.setProperty("/aiPromptText",
        "任務：根據上傳的文件名，從 Schema 和 Template 下拉列表中自動選擇最匹配的選項，並提取廠商名稱。\n" +
        "文件名：" + fileName + "\n" +
        "Schema 選項：[" + schemaDesc + "]\n" +
        "Template 選項：[" + tplDesc + "]\n" +
        "輸出格式：JSON {documentType, schemaId, templateId, vendorName}"
      );

      fetch("/api/ai-match-doctype", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody)
      })
        .then(function (res) {
          if (!res.ok) {
            return res.text().then(function (txt) {
              throw new Error("HTTP " + res.status + ": " + txt.substring(0, 200));
            });
          }
          return res.json();
        })
        .then(function (data) {
          vm.setProperty("/aiMatching", false);
          if (data.error) throw new Error(data.error);

          vm.setProperty("/aiResultText", JSON.stringify(data, null, 2));

          if (data.vendorName) {
            vm.setProperty("/vendorName", data.vendorName + suffix);
          }
          vm.setProperty("/documentType", "custom");
          that._filterSchemas();
          if (data.schemaId) {
            var filtered = vm.getProperty("/filteredSchemas") || [];
            var schemaExists = filtered.some(function (s) { return s.id === data.schemaId; });
            if (schemaExists) {
              vm.setProperty("/schemaId", data.schemaId);
            }
          }
          if (data.templateId) {
            var tplOptions = vm.getProperty("/templateOptions") || [];
            var tplExists = tplOptions.some(function (t) { return t.id === data.templateId; });
            if (tplExists) {
              vm.setProperty("/templateId", data.templateId);
            }
          }

          MessageToast.show("AI 匹配完成：" + (data.vendorName || fileName));
          that._showExtractConfirmDialog();
        })
        .catch(function (err) {
          vm.setProperty("/aiMatching", false);
          vm.setProperty("/aiResultText", "Error: " + err.message);
          console.warn("AI match-doctype failed, using local fallback:", err.message);
          if (vm.getProperty("/documentType") !== "custom") {
            vm.setProperty("/documentType", "custom");
            that._filterSchemas();
          }
        });
    },

    // ── Batch: match multiple files in parallel, then show summary dialog ────
    _matchMultipleFiles: function (fileArray) {
      var vm = this.getView().getModel("viewModel");
      var that = this;

      var customSchemas = (vm.getProperty("/schemas") || []).filter(function (s) {
        return s.documentType === "custom";
      });
      var templates = vm.getProperty("/templates") || [];
      var schemaPayload = customSchemas.map(function (s) {
        return { id: s.id, name: s.name, description: s.description || "" };
      });
      var templatePayload = templates.map(function (t) {
        return { id: t.id, name: t.name, schemaId: t.schemaId, schemaName: t.schemaName || "" };
      });

      vm.setProperty("/aiMatching", true);
      MessageToast.show("AI 正在匹配 " + fileArray.length + " 個文件…");

      // Helper: extract quick vendor name from filename (with file type suffix)
      function quickVendor(fileName) {
        var base = fileName.replace(/\.[^.]+$/, "")
          .replace(/\(pdf[^)]*\)/gi, "")
          .replace(/\(Buyer[^)]*\)/gi, "")
          .replace(/\(excel[^)]*\)/gi, "")
          .replace(/\s+$/, "").trim();
        return base + that._fileTypeSuffix(fileName);
      }

      // Fire all AI match requests in parallel
      var promises = fileArray.map(function (file) {
        return fetch("/api/ai-match-doctype", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName: file.name, schemas: schemaPayload, templates: templatePayload })
        })
          .then(function (res) {
            if (!res.ok) return { vendorName: quickVendor(file.name), schemaId: "", templateId: "" };
            return res.json();
          })
          .then(function (data) {
            if (data.error) return { vendorName: quickVendor(file.name), schemaId: "", templateId: "" };
            return data;
          })
          .catch(function () {
            return { vendorName: quickVendor(file.name), schemaId: "", templateId: "" };
          });
      });

      Promise.all(promises).then(function (results) {
        vm.setProperty("/aiMatching", false);

        // Build match results with file reference
        var matchResults = fileArray.map(function (file, i) {
          var r = results[i];
          var fileSuffix = that._fileTypeSuffix(file.name);
          var vName = (r.vendorName || quickVendor(file.name));
          // Ensure suffix is present
          if (fileSuffix && vName.indexOf(fileSuffix) < 0) {
            vName = vName + fileSuffix;
          }
          // Resolve names for display
          var schema = customSchemas.find(function (s) { return s.id === r.schemaId; });
          var tplOptions = vm.getProperty("/templateOptions") || [];
          var isExcelFile = /\.(xlsx|xls)$/i.test(file.name);
          var tplId = isExcelFile ? "" : (r.templateId || "");
          var tpl = tplOptions.find(function (t) { return t.id === tplId; });
          return {
            file: file,
            fileName: file.name,
            vendorName: vName,
            schemaId: isExcelFile ? "d75eb5a4-950b-46f2-b4f8-11c5dcf0c83f" : (r.schemaId || ""),
            schemaName: isExcelFile ? "Vender_max_excel" : (schema ? schema.name : (r.schemaId || "—")),
            templateId: tplId,
            templateName: isExcelFile ? "-- 不使用 Template --" : (tpl ? tpl.text : (tplId || "—"))
          };
        });

        that._showBatchConfirmDialog(matchResults);
      });
    },

    _showBatchConfirmDialog: function (matchResults) {
      var that = this;
      var vm = this.getView().getModel("viewModel");

      var dialogModel = new JSONModel({ items: matchResults });

      var oTable = new sap.m.Table({
        columns: [
          new sap.m.Column({ header: new sap.m.Text({ text: "文件名" }), width: "30%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "廠商" }), width: "20%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "Schema" }), width: "25%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "Template" }), width: "25%" })
        ]
      });
      oTable.setModel(dialogModel);
      oTable.bindItems({
        path: "/items",
        template: new sap.m.ColumnListItem({
          cells: [
            new sap.m.Text({ text: "{fileName}" }),
            new sap.m.Text({ text: "{vendorName}" }),
            new sap.m.Text({ text: "{schemaName}" }),
            new sap.m.Text({ text: "{templateName}" })
          ]
        })
      });

      var oDialog = new sap.m.Dialog({
        title: "批量提取確認 — " + matchResults.length + " 個文件",
        contentWidth: "700px",
        resizable: true,
        draggable: true,
        content: [oTable],
        beginButton: new sap.m.Button({
          text: "全部提取",
          type: "Emphasized",
          press: function () {
            oDialog.close();
            matchResults.forEach(function (mr) {
              that._submitTaskDirect(mr.file, mr.vendorName, mr.schemaId, mr.templateId);
            });
            MessageToast.show("已提交 " + matchResults.length + " 個提取任務");
          }
        }),
        endButton: new sap.m.Button({
          text: "取消",
          press: function () { oDialog.close(); }
        }),
        afterClose: function () { oDialog.destroy(); }
      });

      oDialog.open();
    },

    /**
     * Submit a task with explicit parameters (used by batch flow).
     */
    _submitTaskDirect: function (file, vendorName, schemaId, templateId) {
      var vm = this.getView().getModel("viewModel");
      var taskModel = this.getOwnerComponent().getModel("taskModel");

      var task = {
        id: "task-" + (++_taskIdCounter),
        vendorName: vendorName,
        fileName: file.name,
        file: file,
        schemaId: schemaId || vm.getProperty("/schemaId"),
        templateId: templateId || "",
        documentType: "custom",
        status: "running",
        statusText: "準備中…",
        elapsed: 0,
        jobId: null,
        rawData: null,
        _pollTimer: null,
        _elapsedTimer: null,
        _pollCount: 0
      };

      var tasks = taskModel.getProperty("/tasks") || [];
      tasks.push(task);
      taskModel.setProperty("/tasks", tasks);
      this._updateTaskCount();

      this._runTask(task);
    },

    onSchemaChange: function () {
      var vm = this.getView().getModel("viewModel");
      this._autoSelectTemplate(vm.getProperty("/schemaId"));
    },

    // ── File Selection ───────────────────────────────────────────────────────
    onFileChange: function () {
      var oInput = this.byId("fileUploader").getDomRef("fu");
      if (oInput && oInput.files && oInput.files.length > 0) {
        this._selectedFile = oInput.files[0];
        var vm = this.getView().getModel("viewModel");
        vm.setProperty("/fileSelected", true);
        var isExcel = /\.(xlsx|xls)$/i.test(this._selectedFile.name);
        vm.setProperty("/isExcel", isExcel);
        if (isExcel) vm.setProperty("/templateId", "");
        this._autoSelectByFileName(this._selectedFile.name);
      } else {
        this._selectedFile = null;
        var vm2 = this.getView().getModel("viewModel");
        vm2.setProperty("/fileSelected", false);
        vm2.setProperty("/isExcel", false);
      }
    },

    onFileSizeExceed: function () {
      MessageBox.error("File size exceeds 10 MB limit.");
    },

    // ── Manual Extract button (also used by confirm dialog) ──────────────────
    onExtract: function () {
      var vm = this.getView().getModel("viewModel");
      if (!vm.getProperty("/vendorName").trim()) {
        MessageToast.show("請先輸入廠商名稱");
        return;
      }
      var oInput = this.byId("fileUploader").getDomRef("fu");
      if (oInput && oInput.files && oInput.files.length > 0) {
        this._selectedFile = oInput.files[0];
      }
      if (!this._selectedFile) {
        MessageToast.show("Please select a file first.");
        return;
      }
      this._submitTask();
    },

    // ══════════════════════════════════════════════════════════════════════════
    // ── ASYNC TASK QUEUE ─────────────────────────────────────────────────────
    // ══════════════════════════════════════════════════════════════════════════

    /**
     * Snapshot current form → create task → reset form → run task in background.
     */
    _submitTask: function () {
      var vm = this.getView().getModel("viewModel");
      var taskModel = this.getOwnerComponent().getModel("taskModel");

      // Snapshot form values
      var task = {
        id: "task-" + (++_taskIdCounter),
        vendorName: vm.getProperty("/vendorName").trim(),
        fileName: this._selectedFile.name,
        file: this._selectedFile,
        schemaId: vm.getProperty("/schemaId"),
        templateId: vm.getProperty("/templateId"),
        documentType: vm.getProperty("/documentType"),
        status: "running",
        statusText: "準備中…",
        elapsed: 0,
        jobId: null,
        rawData: null,
        _pollTimer: null,
        _elapsedTimer: null,
        _pollCount: 0
      };

      // Add to task list
      var tasks = taskModel.getProperty("/tasks") || [];
      tasks.push(task);
      taskModel.setProperty("/tasks", tasks);
      this._updateTaskCount();

      // Reset form for next upload
      this._resetForm();

      // Run extraction in background
      this._runTask(task);
    },

    _resetForm: function () {
      var vm = this.getView().getModel("viewModel");
      this._selectedFile = null;
      vm.setProperty("/vendorName", "");
      vm.setProperty("/fileSelected", false);
      vm.setProperty("/aiPromptText", "");
      vm.setProperty("/aiResultText", "");
      this.byId("fileUploader").clear();
    },

    _getTaskIndex: function (task) {
      var taskModel = this.getOwnerComponent().getModel("taskModel");
      var tasks = taskModel.getProperty("/tasks") || [];
      for (var i = 0; i < tasks.length; i++) {
        if (tasks[i].id === task.id) return i;
      }
      return -1;
    },

    _updateTask: function (task, props) {
      var taskModel = this.getOwnerComponent().getModel("taskModel");
      var idx = this._getTaskIndex(task);
      if (idx < 0) return;
      var basePath = "/tasks/" + idx;
      Object.keys(props).forEach(function (key) {
        task[key] = props[key];
        taskModel.setProperty(basePath + "/" + key, props[key]);
      });
    },

    _startElapsedTimer: function (task) {
      var that = this;
      task._startTime = Date.now();
      task._elapsedTimer = setInterval(function () {
        var elapsed = Math.floor((Date.now() - task._startTime) / 1000);
        that._updateTask(task, { elapsed: elapsed });
      }, 1000);
    },

    _stopTaskTimers: function (task) {
      if (task._pollTimer) { clearInterval(task._pollTimer); task._pollTimer = null; }
      if (task._elapsedTimer) { clearInterval(task._elapsedTimer); task._elapsedTimer = null; }
    },

    /**
     * Dispatch extraction by file type. Each task runs independently.
     */
    _runTask: function (task) {
      var that = this;
      this._startElapsedTimer(task);

      var name = task.fileName.toLowerCase();
      if (name.endsWith(".xlsx") || name.endsWith(".xls")) {
        this._runExcelTask(task);
      } else if (name.includes("b-1")) {
        this._runConfirmedTask(task);
      } else {
        this._runDoxTask(task);
      }
    },

    // ── Excel task ──
    _runExcelTask: function (task) {
      var that = this;
      this._updateTask(task, { statusText: "上傳中…" });

      var formData = new FormData();
      formData.append("file", task.file);

      fetch("/api/extract-excel", { method: "POST", body: formData })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data.error) throw new Error(typeof data.error === "object" ? (data.error.message || JSON.stringify(data.error)) : data.error);
          that._stopTaskTimers(task);
          that._updateTask(task, { status: "done", statusText: "提取成功", rawData: data });
          that._saveVendorDataFromTask(task, "excel", data);
        })
        .catch(function (err) {
          that._stopTaskTimers(task);
          that._updateTask(task, { status: "error", statusText: "失敗: " + err.message });
        });
    },

    // ── DOX confirmed task (B-1 files) ──
    _runConfirmedTask: function (task) {
      var that = this;
      task._startTime = task._startTime || Date.now();
      task._pollCount = 0;

      // Show same Polling... style as real DOX tasks
      this._updateTask(task, { statusText: "上傳中… (0s)" });
      task._progressTimer = setInterval(function () {
        task._pollCount++;
        var elapsed = Math.round((Date.now() - task._startTime) / 1000);
        if (elapsed < 8) {
          that._updateTask(task, { statusText: "上傳中… (" + elapsed + "s)" });
        } else {
          that._updateTask(task, { statusText: "Polling… (" + elapsed + "s)" });
        }
      }, 1000);

      fetch("/api/dox-confirmed?fileName=" + encodeURIComponent(task.fileName))
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data.error) throw new Error(typeof data.error === "object" ? (data.error.message || JSON.stringify(data.error)) : data.error);
          var elapsed = Date.now() - task._startTime;
          var minWait = 55000 + Math.random() * 10000;
          var remaining = Math.max(0, minWait - elapsed);
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(data); }, remaining);
          });
        })
        .then(function (data) {
          clearInterval(task._progressTimer);
          that._stopTaskTimers(task);
          that._updateTask(task, { status: "done", statusText: "提取成功", rawData: data });
          that._saveVendorDataFromTask(task, "pdf", data);
        })
        .catch(function (err) {
          clearInterval(task._progressTimer);
          that._stopTaskTimers(task);
          that._updateTask(task, { status: "error", statusText: "失敗: " + err.message });
        });
    },

    // ── DOX upload + polling task ──
    _runDoxTask: function (task) {
      var that = this;
      this._updateTask(task, { statusText: "上傳中…" });

      var schemas = this.getView().getModel("viewModel").getProperty("/schemas") || [];
      var schema = schemas.find(function (s) { return s.id === task.schemaId; });
      var documentType = schema ? schema.documentType : "custom";

      var formData = new FormData();
      formData.append("file", task.file);
      formData.append("schemaId", task.schemaId);
      formData.append("documentType", documentType);
      if (task.templateId) {
        formData.append("templateId", task.templateId);
      }

      fetch("/api/extract", { method: "POST", body: formData })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data.error) throw new Error(typeof data.error === "object" ? (data.error.message || JSON.stringify(data.error)) : data.error);
          that._updateTask(task, { jobId: data.jobId, statusText: "Job created — polling…" });
          that._startTaskPolling(task, data.jobId);
        })
        .catch(function (err) {
          that._stopTaskTimers(task);
          that._updateTask(task, { status: "error", statusText: "上傳失敗: " + err.message });
        });
    },

    _startTaskPolling: function (task, jobId) {
      var that = this;
      task._pollCount = 0;
      task._pollTimer = setInterval(function () { that._pollTask(task, jobId); }, POLL_INTERVAL_MS);
      this._pollTask(task, jobId);
    },

    _pollTask: function (task, jobId) {
      var that = this;
      task._pollCount++;

      if (task._pollCount > POLL_MAX_RETRIES) {
        this._stopTaskTimers(task);
        this._updateTask(task, { status: "error", statusText: "超時" });
        return;
      }

      this._updateTask(task, { statusText: "Polling… (" + (task._pollCount * POLL_INTERVAL_MS / 1000) + "s)" });

      fetch("/api/jobs/" + encodeURIComponent(jobId))
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data.error) throw new Error(typeof data.error === "object" ? (data.error.message || JSON.stringify(data.error)) : data.error);
          var status = (data.status || "").toLowerCase();

          if (status === "done" || status === "failed") {
            that._stopTaskTimers(task);
            if (status === "done") {
              that._updateTask(task, { status: "done", statusText: "提取成功", rawData: data });
              that._saveVendorDataFromTask(task, "pdf", data);
            } else {
              that._updateTask(task, { status: "error", statusText: "提取失敗" });
            }
          }
        })
        .catch(function (err) {
          that._stopTaskTimers(task);
          that._updateTask(task, { status: "error", statusText: "Poll error: " + err.message });
        });
    },

    onCancelTask: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("taskModel");
      var idx = parseInt(ctx.getPath().split("/").pop(), 10);
      var taskModel = this.getOwnerComponent().getModel("taskModel");
      var tasks = taskModel.getProperty("/tasks") || [];
      var task = tasks[idx];
      if (task) {
        this._stopTaskTimers(task);
        this._updateTask(task, { status: "error", statusText: "已取消" });
      }
    },

    onViewTaskResult: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("taskModel");
      var idx = parseInt(ctx.getPath().split("/").pop(), 10);
      var taskModel = this.getOwnerComponent().getModel("taskModel");
      var task = (taskModel.getProperty("/tasks") || [])[idx];
      if (!task || !task.rawData) {
        MessageToast.show("無提取結果");
        return;
      }

      // Build dialog content
      var rawData = task.rawData;
      var source = (task.fileName.toLowerCase().endsWith(".xlsx") || task.fileName.toLowerCase().endsWith(".xls")) ? "excel" : "pdf";
      var items = this._extractItems(source, rawData);

      // Header fields
      var headerFields = [];
      if (source === "pdf" && rawData.extraction) {
        headerFields = (rawData.extraction.headerFields || [])
          .filter(function (f) { return f.value !== null && f.value !== undefined && f.value !== ""; })
          .map(function (f) {
            var conf = parseFloat(f.confidence || 0);
            return {
              name: f.name,
              value: String(f.value),
              confidencePct: Math.round(conf * 100)
            };
          });
      } else if (rawData.sheets) {
        var sheet = (rawData.sheets || [])[0] || {};
        headerFields = (sheet.headerFields || [])
          .filter(function (f) { return f.value !== null && f.value !== undefined && f.value !== ""; })
          .map(function (f) {
            return { name: String(f.name || ""), value: String(f.value || ""), confidencePct: 100 };
          });
      }

      // Build dialog
      var dialogModel = new JSONModel({
        vendorName: task.vendorName,
        fileName: task.fileName,
        headerFields: headerFields,
        items: items,
        rawJson: JSON.stringify(rawData, null, 2)
      });

      // Header table
      var oHeaderTable = new sap.m.Table({
        headerText: "Header Fields",
        visible: headerFields.length > 0,
        columns: [
          new sap.m.Column({ header: new sap.m.Text({ text: "Field" }), width: "35%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "Value" }), width: "50%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "Confidence" }), width: "15%" })
        ]
      });
      oHeaderTable.setModel(dialogModel);
      oHeaderTable.bindItems({
        path: "/headerFields",
        template: new sap.m.ColumnListItem({
          cells: [
            new sap.m.Text({ text: "{name}" }),
            new sap.m.Text({ text: "{value}", wrapping: true }),
            new sap.m.ObjectNumber({ number: "{confidencePct}", unit: "%" })
          ]
        })
      });

      // Line items table — dynamic columns from first item keys
      var colNames = items.length > 0 ? Object.keys(items[0]).filter(function (k) { return k !== "standardName"; }) : [];
      var oLineTable = new sap.m.Table({
        headerText: "Line Items (" + items.length + ")",
        growing: true,
        growingThreshold: 20,
        visible: items.length > 0
      });
      colNames.forEach(function (name) {
        oLineTable.addColumn(new sap.m.Column({
          header: new sap.m.Text({ text: name })
        }));
      });
      oLineTable.setModel(dialogModel);
      oLineTable.bindItems({
        path: "/items",
        template: new sap.m.ColumnListItem({
          cells: colNames.map(function (name) {
            return new sap.m.Text({ text: "{" + name + "}", wrapping: true });
          })
        })
      });

      // Raw JSON
      var oRawPanel = new sap.m.Panel({
        headerText: "Raw JSON",
        expandable: true,
        expanded: false,
        content: [
          new sap.m.TextArea({ value: "{/rawJson}", width: "100%", rows: 15, editable: false })
        ]
      });
      oRawPanel.setModel(dialogModel);

      var oDialog = new sap.m.Dialog({
        title: task.vendorName + " — 提取結果",
        contentWidth: "80%",
        contentHeight: "80%",
        resizable: true,
        draggable: true,
        content: [oHeaderTable, oLineTable, oRawPanel],
        endButton: new sap.m.Button({
          text: "關閉",
          press: function () { oDialog.close(); }
        }),
        afterClose: function () { oDialog.destroy(); }
      });

      oDialog.open();
    },

    // ══════════════════════════════════════════════════════════════════════════
    // ── SAVE VENDOR DATA (task-based) ────────────────────────────────────────
    // ══════════════════════════════════════════════════════════════════════════

    _saveVendorDataFromTask: function (task, source, rawData) {
      var compareModel = this.getOwnerComponent().getModel("compareModel");
      var vendorName = task.vendorName || task.fileName.replace(/\.[^.]+$/, "");
      var fileName = task.fileName;
      var items = this._extractItems(source, rawData);

      var totalAmount = items.reduce(function (sum, item) { return sum + item.Amount; }, 0);
      var vendors = compareModel.getProperty("/vendors") || [];

      var existingIdx = -1;
      vendors.forEach(function (v, i) {
        if (v.name === vendorName) existingIdx = i;
      });

      var vendorEntry = {
        name: vendorName,
        source: source,
        fileName: fileName,
        totalAmount: totalAmount,
        itemCount: items.length,
        items: items
      };

      if (existingIdx >= 0) {
        vendors[existingIdx] = vendorEntry;
      } else {
        vendors.push(vendorEntry);
      }

      compareModel.setProperty("/vendors", vendors);
      this._updateVendorCount();
    },

    /**
     * Extract normalized line items from raw data (shared by Excel and PDF paths).
     */
    _extractItems: function (source, rawData) {
      function findVal(obj, patterns, fallback) {
        for (var i = 0; i < patterns.length; i++) {
          var p = patterns[i].toLowerCase();
          var keys = Object.keys(obj);
          for (var j = 0; j < keys.length; j++) {
            if (keys[j].toLowerCase() === p || keys[j].toLowerCase().replace(/[_\s]/g, "") === p.replace(/[_\s]/g, "")) {
              var v = obj[keys[j]];
              if (v !== null && v !== undefined && String(v) !== "NaN" && String(v) !== "") {
                return String(v);
              }
            }
          }
        }
        return fallback || "";
      }
      function findNum(obj, patterns) {
        var v = findVal(obj, patterns, "0");
        return parseFloat(v) || 0;
      }

      var items = [];

      if (source === "excel" || rawData.sheets) {
        var sheet = (rawData.sheets || [])[0] || {};
        var sheetRows = sheet.lineItems || [];
        if (sheetRows.length > 0) {
          console.log("[Excel fields]", Object.keys(sheetRows[0]).join(", "));
        }
        items = sheetRows.map(function (row) {
          var r = {};
          Object.keys(row).forEach(function (k) {
            r[k.replace(/\\_/g, "_")] = row[k];
          });
          var pn = findVal(r, ["Product_Name", "Description", "Product", "Item_Description", "品名", "品項", "名稱", "名称", "名稠", "工作项目", "工作項目", "项目名称"]);
          if (!pn) {
            var allKeys = Object.keys(r);
            for (var ki = 0; ki < allKeys.length; ki++) {
              var val = String(r[allKeys[ki]] || "").replace(/^NaN$/, "");
              if (val && !/^\d+(\.\d+)?$/.test(val) && val.length > 1) {
                pn = val;
                break;
              }
            }
          }
          return {
            ItemNumber: findVal(r, ["ItemNumber", "Item No", "Item No.", "Item_No", "ItemNo", "Item Number", "Item", "Unnamed: 0", "序號", "項次", "項目", "項目序號", "No.", "No", "編號", "编号", "序", "行號", "行号"]),
            Product_Name: pn || "",
            Specification: findVal(r, ["Specification", "Spec", "規格", "规格"]),
            Dimension: findVal(r, ["Dimension", "尺寸", "Size"]),
            Unit: findVal(r, ["Unit", "單位", "单位", "UOM"]),
            Currency: findVal(r, ["Currency", "幣別", "币别"], "TWD"),
            Unit_Price: findNum(r, ["Unit Price", "Unit_Price", "L/P", "CDB", "單價", "单价", "複價", "复价", "復價", "Price"]),
            Qty: findNum(r, ["Qty", "Quantity", "數量", "数量"]),
            Amount: findNum(r, ["Amount", "L/P*Q", "CDB*Q", "金額", "金额", "Total"]),
            Remark: findVal(r, ["Remark", "備註", "备注", "附注", "附註", "Note", "Comments"])
          };
        }).filter(function (item) {
          return item.Product_Name !== "";
        });
      } else {
        var extraction = rawData.extraction || {};
        var rawItems = extraction.lineItems || [];
        items = rawItems.map(function (item) {
          var fields = Array.isArray(item) ? item : (item.columns || item.fields || []);
          var row = {};
          fields.forEach(function (f) {
            row[f.name] = f.value != null ? String(f.value) : "";
          });
          return {
            ItemNumber: findVal(row, ["ItemNumber", "Item_No.", "itemNumber", "item_no", "序號", "項次"]),
            Product_Name: findVal(row, ["productName", "Product_Name", "WorkItem", "description", "Description", "itemDescription", "materialDescription", "name", "item", "品名"]),
            Specification: findVal(row, ["specification", "Specification", "spec", "規格"]),
            Dimension: findVal(row, ["dimension", "Dimension", "size", "尺寸"]),
            Unit: findVal(row, ["unit", "Unit", "unitOfMeasure", "uom", "單位"]),
            Currency: findVal(row, ["currency", "Currency", "currencyCode", "幣別"], "TWD"),
            Unit_Price: findNum(row, ["UnitPrice", "unitPrice", "Unit Price", "Unit_Price", "price", "單價", "单价"]),
            Qty: findNum(row, ["Qty", "qty", "quantity", "Quantity", "Number", "數量", "数量"]),
            Amount: findNum(row, ["Amount", "amount", "netAmount", "totalAmount", "金額", "金额", "Total"]),
            Remark: findVal(row, ["remark", "Remark", "note", "comments", "備註"])
          };
        }).filter(function (item) {
          return item.Product_Name !== "";
        });
      }

      return items;
    },

    _formatFieldName: function (name) {
      return (name || "").replace(/([A-Z])/g, " $1").replace(/^./, function (s) { return s.toUpperCase(); });
    },

    _updateVendorCount: function () {
      try {
        var compareModel = this.getOwnerComponent().getModel("compareModel");
        var vendors = compareModel.getProperty("/vendors") || [];
        this.getView().getModel("viewModel").setProperty("/vendorCount", vendors.length);
      } catch (e) { /* component not ready yet */ }
    },

    _updateTaskCount: function () {
      try {
        var taskModel = this.getOwnerComponent().getModel("taskModel");
        var tasks = taskModel.getProperty("/tasks") || [];
        this.getView().getModel("viewModel").setProperty("/taskCount", tasks.length);
      } catch (e) { /* component not ready yet */ }
    },

    // ── Navigation ──────────────────────────────────────────────────────────
    onNavToCompare: function () {
      this.getOwnerComponent().getRouter().navTo("compare");
    },

    onDeleteVendor: function (oEvent) {
      var oItem = oEvent.getParameter("listItem");
      var sPath = oItem.getBindingContext("compareModel").getPath();
      var idx = parseInt(sPath.split("/").pop(), 10);

      var compareModel = this.getOwnerComponent().getModel("compareModel");
      var vendors = compareModel.getProperty("/vendors") || [];
      vendors.splice(idx, 1);
      compareModel.setProperty("/vendors", vendors);
      this._updateVendorCount();
    },

    // ── AI Field Normalization ──────────────────────────────────────────────
    onNormalizeFields: function () {
      var vm = this.getView().getModel("viewModel");
      var compareModel = this.getOwnerComponent().getModel("compareModel");
      var vendors = compareModel.getProperty("/vendors") || [];
      var that = this;

      if (vendors.length === 0) {
        MessageToast.show("請先上傳廠商數據");
        return;
      }

      vm.setProperty("/normalizing", true);
      MessageToast.show("正在用 AI 整理字段…");

      fetch("/api/ai-normalize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vendors: vendors })
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          vm.setProperty("/normalizing", false);
          if (data.error) throw new Error(data.error);

          var groups = data.groups || [];
          that._showNormalizeConfirmDialog(groups, vendors);
        })
        .catch(function (err) {
          vm.setProperty("/normalizing", false);
          MessageBox.error("字段整理失敗:\n" + err.message);
        });
    },

    _showNormalizeConfirmDialog: function (groups, vendors) {
      var compareModel = this.getOwnerComponent().getModel("compareModel");

      var displayRows = groups.map(function (g, gi) {
        var vendorDetails = (g.items || []).map(function (ref) {
          var vendor = vendors.find(function (v) { return v.name === ref.vendor; });
          var item = (vendor && vendor.items) ? vendor.items[ref.index] : null;
          return {
            vendor: ref.vendor, refIndex: ref.index, selected: true,
            Product_Name: item ? (item.Product_Name || "") : "",
            Specification: item ? (item.Specification || "") : "",
            Dimension: item ? (item.Dimension || "") : "",
            Unit: item ? (item.Unit || "") : "",
            Currency: item ? (item.Currency || "") : "",
            Unit_Price: item ? (item.Unit_Price != null ? String(item.Unit_Price) : "") : "",
            Qty: item ? (item.Qty != null ? String(item.Qty) : "") : "",
            Remark: item ? (item.Remark || "") : ""
          };
        });
        return {
          index: gi + 1, standardName: g.standardName,
          vendorCount: (g.items || []).length, vendorItems: vendorDetails,
          confirmed: false, editing: false
        };
      });

      var dialogModel = new JSONModel({ groupCount: groups.length, rows: displayRows, rawJson: JSON.stringify(groups, null, 2) });

      var oTable = new sap.m.Table({
        columns: [
          new sap.m.Column({ header: new sap.m.Text({ text: "#" }), width: "3%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "統一名稱" }), width: "18%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "廠商數" }), width: "5%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "各廠商物料明細" }), width: "59%" }),
          new sap.m.Column({ header: new sap.m.Text({ text: "操作" }), width: "15%", hAlign: "Center" })
        ]
      });
      oTable.setModel(dialogModel);
      oTable.bindItems({
        path: "/rows",
        template: new sap.m.ColumnListItem({
          highlight: "{= ${confirmed} ? 'Success' : 'None'}",
          cells: [
            new sap.m.Text({ text: "{index}" }),
            new sap.m.VBox({ items: [
              new sap.m.Input({ value: "{standardName}", editable: "{editing}", width: "100%" }),
              new sap.m.Label({ text: "已確認", visible: "{confirmed}", design: "Bold" })
            ]}),
            new sap.m.ObjectNumber({ number: "{vendorCount}", state: "Success" }),
            new sap.m.Table({
              backgroundDesign: "Transparent", showSeparators: "Inner",
              columns: [
                new sap.m.Column({ header: new sap.m.Text({ text: "廠商" }), width: "11%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "品名" }), width: "15%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "規格" }), width: "12%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "尺寸" }), width: "8%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "單位" }), width: "6%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "單價" }), width: "10%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "數量" }), width: "6%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "備註" }), width: "17%" }),
                new sap.m.Column({ header: new sap.m.Text({ text: "合併" }), width: "5%", hAlign: "Center" })
              ],
              items: { path: "vendorItems", template: new sap.m.ColumnListItem({
                highlight: "{= ${selected} ? 'Success' : 'None'}",
                cells: [
                  new sap.m.Text({ text: "{vendor}" }),
                  new sap.m.Text({ text: "{Product_Name}", wrapping: true }),
                  new sap.m.Text({ text: "{Specification}", wrapping: true }),
                  new sap.m.Text({ text: "{Dimension}" }),
                  new sap.m.Text({ text: "{Unit}" }),
                  new sap.m.Text({ text: "{Unit_Price}" }),
                  new sap.m.Text({ text: "{Qty}" }),
                  new sap.m.Text({ text: "{Remark}", wrapping: true }),
                  new sap.m.CheckBox({ selected: "{selected}" })
                ]
              })}
            }),
            new sap.m.HBox({ justifyContent: "Center", items: [
              new sap.m.Button({ icon: "sap-icon://accept", type: "Accept", tooltip: "確認此組", visible: "{= !${confirmed}}",
                press: function (e) { var p = e.getSource().getBindingContext().getPath(); dialogModel.setProperty(p + "/confirmed", true); dialogModel.setProperty(p + "/editing", false); } }),
              new sap.m.Button({ icon: "sap-icon://edit", type: "Transparent", tooltip: "編輯名稱", visible: "{= !${confirmed}}",
                press: function (e) { var p = e.getSource().getBindingContext().getPath(); dialogModel.setProperty(p + "/editing", !dialogModel.getProperty(p + "/editing")); } }),
              new sap.m.Button({ icon: "sap-icon://undo", type: "Transparent", tooltip: "撤銷確認", visible: "{confirmed}",
                press: function (e) { dialogModel.setProperty(e.getSource().getBindingContext().getPath() + "/confirmed", false); } })
            ]})
          ]
        })
      });

      var oRawPanel = new sap.m.Panel({ headerText: "AI Core 原始輸出", expandable: true, expanded: false,
        content: [new sap.m.TextArea({ value: "{/rawJson}", width: "100%", rows: 12, editable: false })] });
      oRawPanel.setModel(dialogModel);

      var oDialog = new sap.m.Dialog({
        title: "AI 字段整理結果 — " + groups.length + " 組物料合併",
        contentWidth: "95%", contentHeight: "80%", resizable: true, draggable: true,
        content: [
          new sap.m.Toolbar({ content: [
            new sap.m.Text({ text: "AI 識別出 " + groups.length + " 組相同/相似物料。在明細中勾選要合併的項目，可編輯統一名稱後套用。" }),
            new sap.m.ToolbarSpacer(),
            new sap.m.Button({ text: "全部確認", type: "Transparent", icon: "sap-icon://accept",
              press: function () { var rows = dialogModel.getProperty("/rows") || []; rows.forEach(function (r, i) { dialogModel.setProperty("/rows/" + i + "/confirmed", true); dialogModel.setProperty("/rows/" + i + "/editing", false); }); } })
          ]}),
          oTable, oRawPanel
        ],
        beginButton: new sap.m.Button({ text: "套用合併", type: "Emphasized",
          press: function () {
            var rows = dialogModel.getProperty("/rows") || [], appliedCount = 0;
            rows.forEach(function (row, gi) {
              var g = groups[gi]; if (!g) return; var hasChecked = false;
              (row.vendorItems || []).forEach(function (vi) {
                if (!vi.selected) return; hasChecked = true;
                var vendor = vendors.find(function (v) { return v.name === vi.vendor; });
                if (vendor && vendor.items && vendor.items[vi.refIndex] !== undefined) vendor.items[vi.refIndex].standardName = row.standardName;
              });
              if (hasChecked) appliedCount++;
            });
            oDialog.close(); compareModel.setProperty("/vendors", vendors);
            MessageToast.show("字段整理已套用：" + appliedCount + " / " + groups.length + " 組物料");
          }
        }),
        endButton: new sap.m.Button({ text: "取消", press: function () { oDialog.close(); } }),
        afterClose: function () { oDialog.destroy(); }
      });
      oDialog.open();
    },

    // ── UI Helpers ───────────────────────────────────────────────────────────
    _showExtractConfirmDialog: function () {
      var vm = this.getView().getModel("viewModel");
      var that = this;

      var vendorName = vm.getProperty("/vendorName") || "";
      var fileName = this._selectedFile ? this._selectedFile.name : "";
      var schemas = vm.getProperty("/filteredSchemas") || [];
      var schemaId = vm.getProperty("/schemaId");
      var schema = schemas.find(function (s) { return s.id === schemaId; });
      var schemaName = schema ? schema.name : schemaId;
      var tplOptions = vm.getProperty("/templateOptions") || [];
      var templateId = vm.getProperty("/templateId");
      var tpl = tplOptions.find(function (t) { return t.id === templateId; });
      var tplName = tpl ? tpl.text : (templateId || "無");

      MessageBox.confirm(
        "文件：" + fileName + "\n" +
        "廠商：" + vendorName + "\n" +
        "Schema：" + schemaName + "\n" +
        "Template：" + tplName + "\n\n" +
        "是否立即開始提取？",
        {
          title: "AI 匹配完成 — 確認提取",
          emphasizedAction: MessageBox.Action.OK,
          onClose: function (action) {
            if (action === MessageBox.Action.OK) {
              that._submitTask();
            }
          }
        }
      );
    },

    onClear: function () {
      this._resetForm();
    }
  });
});
