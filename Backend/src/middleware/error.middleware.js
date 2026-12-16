const { success } = require("zod");
const {AppError} = require("../errors/AppError");
const errorHandler = (error,req,res,next) =>{

    console.log(error);
    if(error instanceof AppError){
        return res.status(error.statusCode).json({
            success:false,
            message:error.message
        });
    }

    return res.status(500).json({
        success: false,
        message:"Internal server error"
    });
    
}

module.exports = errorHandler;