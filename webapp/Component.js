sap.ui.define([
  "sap/ui/core/UIComponent",
  "sap/ui/model/json/JSONModel"
], function (UIComponent, JSONModel) {
  "use strict";
  return UIComponent.extend("docai.Component", {
    metadata: { manifest: "json" },
    init: function () {
      UIComponent.prototype.init.apply(this, arguments);

      // Shared model for RFQ vendor comparison data
      var oCompareModel = new JSONModel({ vendors: [] });
      this.setModel(oCompareModel, "compareModel");

      // Task queue for async extraction jobs
      var oTaskModel = new JSONModel({ tasks: [] });
      this.setModel(oTaskModel, "taskModel");

      this.getRouter().initialize();
    }
  });
});
